/**
 * Build swap call for arbitrage contract using adapter layer
 * 
 * This ensures parity with classify-canary.ts and handles all router quirks
 * (tickSpacing, Algebra deployer, etc.) automatically via adapter routing.
 */

import type { PublicClient, Address } from 'viem';
import type { RouterProfile, SwapPlan } from '../types.js';
import { makeEvmAdapter } from '../dex/adapterFactory.js';
import { getProfileByKey } from '../dex/registry.js';
import { getPoolMetadata } from '../dex/poolMetadataCache.js';

export interface BuildSwapCallParams {
  publicClient: PublicClient;
  profileKey: string;
  pool: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  recipient: Address;
  rpc: string;
  deadlineSec?: number;
  slippageBps?: number;
  fee?: number;
  tickSpacing?: number;
  stable?: boolean;
}

export interface BuildSwapCallResult {
  to: Address;              // Router address
  data: `0x${string}`;      // Encoded swap calldata
  value: bigint;            // Usually 0n
  amountOut: bigint;        // Quoted output amount
  minOut: bigint;           // Minimum output (with slippage)
}

/**
 * Build swap call using adapter layer (handles all router variants automatically)
 */
export async function buildSwapCallFromProfile(
  params: BuildSwapCallParams
): Promise<BuildSwapCallResult> {
  const {
    publicClient,
    profileKey,
    pool,
    tokenIn,
    tokenOut,
    amountIn,
    recipient,
    rpc,
    deadlineSec = 300,
    slippageBps = 100,
    fee,
    tickSpacing,
    stable,
  } = params;

  // Get profile
  const profile = getProfileByKey(profileKey);
  if (!profile) {
    throw new Error(`Unknown profile: ${profileKey}`);
  }

  // Get cached metadata if available (for fee/tickSpacing/stable hints)
  const cachedMetadata = getPoolMetadata(pool);

  // Build swap plan
  const plan: SwapPlan = {
    familyKey: profileKey,
    pool,
    tokenIn,
    tokenOut,
    amount: amountIn,
    side: 'exactIn',
    recipient,
    deadlineSec,
    slippageBps,
    // Use provided hints or fall back to cached metadata
    fee: fee ?? cachedMetadata?.fee,
    tickSpacing: tickSpacing ?? cachedMetadata?.tickSpacing,
    // Note: stable is not in SwapPlan type, but adapter will read it from pool if needed
    // Skip validations for arbitrage (we trust the pools are valid)
    skipFactoryValidation: true,
    skipApprovalCheck: true,
    skipSimulation: true,
  };

  // Create adapter (handles tickSpacing routing automatically)
  // Note: We only need publicClient for quoting/encoding, walletClient is optional
  const adapter = makeEvmAdapter(
    {
      publicClient,
      walletClient: publicClient as any, // Type cast - we won't use walletClient methods
    },
    profile,
    rpc
  );

  // Plan and quote (returns both quote and encoded tx)
  const { quote, tx } = await adapter.planAndQuote(plan);

  return {
    to: tx.to,
    data: tx.data,
    value: tx.value ?? 0n,
    amountOut: quote.amountOut,
    minOut: quote.minOut,
  };
}

