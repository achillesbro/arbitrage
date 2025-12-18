import type { PublicClient } from 'viem';
import type { Address } from '../dex/types.js';
import type { ArbCandidate, ArbStep, SwapLegPlan } from '../types/arbCandidate.js';
import { quoteExactIn } from '../quote/facade.js';
import { readPoolStatesBatch, type PoolMeta } from '../state/index.js';
import { buildSwapCallFromProfile } from './buildAdapterStep.js';

export type RebuildOptions = {
  arbContract: `0x${string}`;
  publicClient: PublicClient;
  newAmountHypeIn: bigint;
  deadlineSec: number; // e.g., 20
  // Testing knobs:
  minProfitHypeWei?: bigint; // Allow overriding profit floor (default = candidate.minHypeProfit scaled)
  slippageBps?: number; // Default 30 or 50; used to compute minOut from quoted out
  // Pool metadata lookup (required to read states)
  poolMetas: Map<string, PoolMeta>; // pool address (lowercase) -> PoolMeta
};

/**
 * Rebuilds a candidate at a new HYPE input size by:
 * 1. Re-quoting each leg at the new size
 * 2. Re-encoding via adapters (Phase 2 parity)
 * 3. Recomputing minOuts, chaining, and minHypeProfit
 * 4. Refreshing deadline
 *
 * This function produces a fresh, internally consistent candidate.
 */
export async function rebuildCandidateAtHypeSize(
  candidate: ArbCandidate,
  opts: RebuildOptions
): Promise<ArbCandidate> {
  const {
    arbContract,
    publicClient,
    newAmountHypeIn,
    deadlineSec,
    minProfitHypeWei,
    slippageBps = 30,
    poolMetas,
  } = opts;

  if (!candidate.plan || !candidate.plan.legs || candidate.plan.legs.length === 0) {
    throw new Error('candidate missing plan metadata required for rebuild');
  }

  const deadline = BigInt(Math.floor(Date.now() / 1000) + deadlineSec);
  const deadlineBig = deadline;

  // Read pool states for all legs
  const poolAddresses = candidate.plan.legs.map((leg) => leg.pool.toLowerCase() as Address);
  const uniquePools = Array.from(new Set(poolAddresses));
  const metasToRead: PoolMeta[] = [];
  for (const poolAddr of uniquePools) {
    const meta = poolMetas.get(poolAddr.toLowerCase());
    if (!meta) {
      throw new Error(`pool metadata not found for ${poolAddr} (required for rebuild)`);
    }
    metasToRead.push(meta);
  }

  const { states } = await readPoolStatesBatch(publicClient, metasToRead);

  // Helper to get pool state
  const getPoolState = (poolAddr: string) => {
    const state = states.get(poolAddr.toLowerCase() as Address) || states.get(poolAddr as Address);
    if (!state) {
      throw new Error(`pool state not found for ${poolAddr} (required for rebuild)`);
    }
    return state;
  };

  // Helper to get pool meta
  const getPoolMeta = (poolAddr: string) => {
    const meta = poolMetas.get(poolAddr.toLowerCase());
    if (!meta) {
      throw new Error(`pool metadata not found for ${poolAddr}`);
    }
    return meta;
  };

  // Rebuild steps by processing each leg in order
  const steps: ArbStep[] = [];
  let currentAmountIn: bigint = newAmountHypeIn; // Start with WHYPE (1:1 on wrap)

  for (let i = 0; i < candidate.plan.legs.length; i++) {
    const leg = candidate.plan.legs[i];
    const poolMeta = getPoolMeta(leg.pool);
    const poolState = getPoolState(leg.pool);

    // Quote output at current input size
    const quote = quoteExactIn(poolMeta, poolState, leg.tokenIn as Address, currentAmountIn);
    if (!quote || quote.amountOut === 0n) {
      throw new Error(`rebuild: quote failed for leg ${i} (${leg.kind}) at pool ${leg.pool}`);
    }

    // Compute minOut with slippage tolerance
    const minOut = (quote.amountOut * BigInt(10_000 - slippageBps)) / 10_000n;

    // Encode swap via adapter (Phase 2 parity)
    const enc = await buildSwapCallFromProfile({
      profileKey: leg.profileKey,
      pool: leg.pool,
      tokenIn: leg.tokenIn,
      tokenOut: leg.tokenOut,
      amountIn: currentAmountIn,
      minOut,
      recipient: arbContract,
      deadline: deadlineBig,
      publicClient,
      fee: leg.fee,
      stable: leg.stable,
    });

    steps.push({
      target: enc.to,
      value: enc.value.toString(),
      data: enc.data,
    });

    // Chain: next leg's input is this leg's guaranteed output (conservative)
    // This ensures step[i+1] never requests more than step[i] guarantees to output
    currentAmountIn = minOut;
  }

  // Compute minHypeProfit
  // If we have a final WHYPE amount, profit = final - initial
  // Otherwise, the last leg should be a settle leg to WHYPE
  const finalWhypeOut = currentAmountIn; // After all legs, this is the guaranteed WHYPE output
  const estimatedProfit = finalWhypeOut > newAmountHypeIn ? finalWhypeOut - newAmountHypeIn : 0n;
  const floorProfit = minProfitHypeWei ?? 0n;
  const minHypeProfit = estimatedProfit > floorProfit ? estimatedProfit : floorProfit;

  // Build rebuilt candidate
  const rebuilt: ArbCandidate = {
    ...candidate,
    amountHypeIn: newAmountHypeIn.toString(),
    minHypeProfit: minHypeProfit.toString(),
    deadline: Number(deadline),
    steps,
    // Keep plan unchanged (it's the blueprint)
    plan: candidate.plan,
    // Clear or recompute profit metrics (we don't have cheap USD conversion here)
    netProfitBps: candidate.netProfitBps, // Keep original for reference
    netProfitUsd: candidate.netProfitUsd, // Keep original for reference
    gasUsd: candidate.gasUsd, // Keep if static
    notes: [
      ...(candidate.notes || []),
      `rebuilt_at_size=${newAmountHypeIn.toString()}`,
      `slippageBps=${slippageBps}`,
    ],
  };

  return rebuilt;
}

