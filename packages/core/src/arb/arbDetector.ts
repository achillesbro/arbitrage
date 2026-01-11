/**
 * ArbDetector - Fast local screening + on-chain confirmation + execution
 * 
 * Runs per-block to detect KNTQ arbitrage opportunities:
 * 1. Screen: Local spot quotes (no RPC) for all pool pairs
 * 2. Confirm: On-chain quoter for top candidates
 * 3. Execute: Submit tx to SimpleArbitrage contract
 */

import { createPublicClient, createWalletClient, http, type PublicClient, type WalletClient, encodeFunctionData, type Address, type Hex } from 'viem';
import type { BlockTick } from '../evm/blockClock.js';
import type { PoolStateStore, PoolState, PoolConfig } from '../evm/poolStateStore.js';
import { encodeV3SwapTuple, encodeV3SwapFlat, encodeAlgebraSwap, getRouterType, type RouterType, type V3SwapParams, type AlgebraSwapParams } from './encodeArbSwap.js';
import { getProfileByKey } from '../dex/registry.js';
import { getLockedProfile } from '../dex/profileLock.js';
import { getPoolMetadata } from '../dex/poolMetadataCache.js';
import { ALGEBRA_FEE_FALLBACK_PPM } from '../dex/policy.js';
import type { RouterProfile } from '../dex/types.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export type QuoteOk = { ok: true; amountOut: bigint };
export type QuoteErr = { ok: false; code: string; msg: string };
export type QuoteRes = QuoteOk | QuoteErr;

export type QuoteBreakdown = {
  ok: boolean;
  outRaw?: bigint;       // fee-adjusted spot output (fee applied before spot math, no haircut)
  feeTier?: number;      // for v3 pools (e.g., 500, 3000, 10000) if known
  feePpm?: number;       // fee in parts per million (applied to amountIn before spot math)
  feeSource?: 'snapshot' | 'metadata' | 'fallback'; // source of fee value
  feeModel?: string;     // 'univ3_feeTier' | 'univ2_30bps' | 'algebra_dynamic' | 'unknown'
  notes?: string[];      // optional debug notes
  errCode?: string;
  errMsg?: string;
};

export type QuoteFailSample = {
  pool: Address;
  family: string;
  tokenIn: Address;
  tokenOut: Address;
  poolToken0: Address;
  poolToken1: Address;
  amountIn: string;
  sqrtPriceX96?: string;
  snapBlock?: string;
  code: string;
  msg: string;
};

export interface PoolRef {
  address: Address;
  family: 'univ3' | 'algebra' | 'univ2';
  token0: Address;
  token1: Address;
  fee?: number;
  router?: Address; // Optional - resolved lazily during confirm/execute
  routerType?: RouterType; // Optional - resolved lazily during confirm/execute
  profileKey?: string; // Optional - resolved lazily during confirm/execute
  algebraDeployer?: Address;
  executionDisabled?: boolean; // Set to true if router resolution fails
}

export interface PoolSnapshot {
  pool: Address;
  kind: 'v3' | 'algebra' | 'v2' | 'unknown';
  blockNumber: bigint;
  sqrtPriceX96?: bigint;
  reserve0?: bigint;
  reserve1?: bigint;
  feePpm?: number; // For Algebra pools: fee in ppm from globalState
}

export interface Candidate {
  buyPool: PoolRef;
  sellPool: PoolRef;
  tokenMid: Address;
  amountIn: bigint;
  estAmountOut: bigint;
  estProfit: bigint;
  estEdgeBps: bigint;
  screenBlock: bigint;
}

export interface ConfirmedCandidate {
  candidate: Candidate;
  quote1Out: bigint;
  quote2Out: bigint;
  profit: bigint;
  edgeBps: bigint;
  minProfit: bigint;
  deadline: bigint;
}

export interface KntqPoolInput {
  address: Address;
  family: 'univ3' | 'algebra' | 'univ2';
  token0: Address;
  token1: Address;
  fee?: number;
  deployer?: Address; // For Algebra pools
  router?: Address; // Optional - pre-resolved
  routerType?: string; // Optional - pre-resolved
}

export interface BestCandidateDetail {
  poolA: Address;
  poolB: Address;
  midToken: Address;
  amountIn: bigint;
  outMid: bigint;
  outKntq2: bigint;
  profit: bigint;
  edgeBps: bigint;
  snapBlockA: bigint;
  snapBlockB: bigint;
  sqrtPA?: string;
  sqrtPB?: string;
  sizeLabel?: string; // Which size won (e.g., "1", "10", "100")
  leg1Breakdown?: QuoteBreakdown; // Breakdown for leg 1 (poolA)
  leg2Breakdown?: QuoteBreakdown; // Breakdown for leg 2 (poolB)
}

export interface ArbDetectorOptions {
  kntqAddress: Address;
  pools: KntqPoolInput[]; // Static pool list (no profile lock required)
  poolStateStore: PoolStateStore;
  publicClient: PublicClient;
  walletClient?: WalletClient;
  arbContract: Address;
  amountIn: bigint;
  sizes?: bigint[]; // Multi-size screening (default: [1, 10, 100] in KNTQ units with 18 decimals)
  minEdgeBpsScreen?: number; // Default 5 bps
  minEdgeBpsConfirm?: number; // Default 10 bps
  minProfitAbs?: bigint; // Minimum absolute profit (after gas)
  topKScreen?: number; // Default 3
  maxConfirmPerBlock?: number; // Default 1
  allowMultiPerBlock?: boolean; // Default false
  profitKeepPpm?: number; // Default 800000 (80%)
  gasBufferKntq?: bigint; // Gas buffer in KNTQ (optional, alternative to profitKeepPpm)
  execBufferBps?: number; // Execution buffer in basis points for amountOutMinimum (default 10)
  log?: (obj: any, msg?: string) => void;
}

export interface ArbDetectorState {
  startedAtMs: number | null;
  ticksProcessed: number;
  candidatesScreened: number;
  candidatesConfirmed: number;
  txsSubmitted: number;
  errorsCount: number;
  lastTickBlock?: bigint;
}

// ═══════════════════════════════════════════════════════════════════════════════
// QUOTER HELPERS (reuse from arb-execute.ts pattern)
// ═══════════════════════════════════════════════════════════════════════════════

// Minimal quoter ABIs
const QUOTER_V2_SINGLE_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'view',
    inputs: [{
      name: 'params',
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'sqrtPriceLimitX96', type: 'uint160' },
      ]
    }],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'sqrtPriceX96After', type: 'uint160' },
      { name: 'initializedTicksCrossed', type: 'uint32' },
      { name: 'gasEstimate', type: 'uint256' },
    ]
  }
] as const;

const QUOTER_V1_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'view',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'sqrtPriceLimitX96', type: 'uint160' },
    ],
    outputs: [{ name: 'amountOut', type: 'uint256' }]
  }
] as const;

const ALGEBRA_QUOTER_V2_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'view',
    inputs: [{
      name: 'params',
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'deployer', type: 'address' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'limitSqrtPrice', type: 'uint160' },
      ]
    }],
    outputs: [
      { name: 'amountOut', type: 'uint256' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'sqrtPriceX96After', type: 'uint160' },
      { name: 'ticksCrossed', type: 'uint32' },
      { name: 'gasEstimate', type: 'uint256' },
      { name: 'fee', type: 'uint16' },
    ]
  }
] as const;

/**
 * Resolve router/quoter info for a pool (lazy resolution)
 */
function resolvePoolExecutionInfo(poolRef: PoolRef): {
  router: Address;
  routerType: RouterType;
  profileKey: string;
  quoterV2: Address;
  quoterV1?: Address;
  algebraDeployer?: Address;
} | null {
  // If already resolved, return it
  if (poolRef.router && poolRef.routerType && poolRef.profileKey) {
    const profile = getProfileByKey(poolRef.profileKey);
    return {
      router: poolRef.router,
      routerType: poolRef.routerType,
      profileKey: poolRef.profileKey,
      quoterV2: profile.quoterV2 as Address,
      quoterV1: (profile as any).quoterV1 as Address | undefined,
      algebraDeployer: poolRef.algebraDeployer || ((profile as any).meta?.algebraDeployer as Address | undefined),
    };
  }

  // Try to resolve from profile lock
  const profileKey = getLockedProfile(poolRef.address);
  if (!profileKey) {
    return null;
  }

  const profile = getProfileByKey(profileKey);
  const router = profile.router as Address;
  const routerType = getRouterType(router);
  if (!routerType) {
    return null;
  }

  // Cache the resolved info
  poolRef.router = router;
  poolRef.routerType = routerType;
  poolRef.profileKey = profileKey;
  poolRef.algebraDeployer = poolRef.algebraDeployer || ((profile as any).meta?.algebraDeployer as Address | undefined);

  return {
    router,
    routerType,
    profileKey,
    quoterV2: profile.quoterV2 as Address,
    quoterV1: (profile as any).quoterV1 as Address | undefined,
    algebraDeployer: poolRef.algebraDeployer,
  };
}

async function quoteSwap(
  publicClient: PublicClient,
  poolRef: PoolRef,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint
): Promise<bigint> {
  // Resolve router/quoter info lazily
  const execInfo = resolvePoolExecutionInfo(poolRef);
  if (!execInfo) {
    throw new Error(`Cannot resolve router/quoter for pool ${poolRef.address}`);
  }

  const { quoterV2, quoterV1, routerType } = execInfo;

  if (!quoterV2 || quoterV2 === '0x0000000000000000000000000000000000000000') {
    throw new Error(`No quoter available for router ${execInfo.router}`);
  }

  const errors: string[] = [];
  const fee = poolRef.fee || 3000;

  // Try Algebra quoter first if it's an Algebra pool
  if (routerType === 'algebra') {
    const algebraDeployer = execInfo.algebraDeployer || '0x0000000000000000000000000000000000000000';

    // Try Algebra V2 quoter (struct args) first
    try {
      const result = await publicClient.readContract({
        address: quoterV2 as Address,
        abi: ALGEBRA_QUOTER_V2_ABI,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn,
          tokenOut,
          deployer: algebraDeployer,
          amountIn,
          limitSqrtPrice: 0n,
        }],
      });
      const amountOut = (result as [bigint, bigint, bigint, number, bigint, number])[0];
      return amountOut;
    } catch (e: any) {
      errors.push(`Algebra V2: ${e.message?.slice(0, 60) || e}`);
    }

    // Try Algebra V1 quoter (flat args)
    const v1Addr = quoterV1 || quoterV2;
    try {
      const result = await publicClient.readContract({
        address: v1Addr as Address,
        abi: QUOTER_V1_ABI,
        functionName: 'quoteExactInputSingle',
        args: [tokenIn, tokenOut, 0, amountIn, 0n], // Algebra V1 uses fee=0 in flat args
      });
      return result as bigint;
    } catch (e: any) {
      errors.push(`Algebra V1: ${e.message?.slice(0, 60) || e}`);
    }
  }

  // Try V2 quoter (struct args)
  try {
    const result = await publicClient.readContract({
      address: quoterV2 as Address,
      abi: QUOTER_V2_SINGLE_ABI,
      functionName: 'quoteExactInputSingle',
      args: [{
        tokenIn,
        tokenOut,
        fee,
        amountIn,
        sqrtPriceLimitX96: 0n,
      }],
    });
    const amountOut = (result as [bigint, bigint, number, bigint])[0];
    return amountOut;
  } catch (e: any) {
    errors.push(`V2 struct: ${e.message?.slice(0, 60) || e}`);
  }

  // Try V1 quoter (flat args)
  const v1Addr = quoterV1 || quoterV2;
  try {
    const result = await publicClient.readContract({
      address: v1Addr as Address,
      abi: QUOTER_V1_ABI,
      functionName: 'quoteExactInputSingle',
      args: [tokenIn, tokenOut, fee, amountIn, 0n],
    });
    return result as bigint;
  } catch (e: any) {
    errors.push(`V1 flat: ${e.message?.slice(0, 60) || e}`);
  }

  throw new Error(`All quoter methods failed:\n${errors.join('\n')}`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// ARBDETECTOR
// ═══════════════════════════════════════════════════════════════════════════════

export class ArbDetector {
  private opts: Required<Omit<ArbDetectorOptions, 'walletClient' | 'log' | 'sizes' | 'execBufferBps'>> & Pick<ArbDetectorOptions, 'walletClient' | 'log' | 'sizes'> & { execBufferBps: number };
  private state: ArbDetectorState;
  private poolRefs: Map<Address, PoolRef>;
  private busy = false;
  private lastTxBlock: bigint | null = null;
  private lastReasonLogAt: number | null = null;
  private lastSampleLoggedAtMs: number | null = null;
  private lastSampleCode: string | null = null;
  private lastBestCandidateLogAt: number | null = null;
  private lastBestCandidateKey: string | null = null;
  private sizes: bigint[]; // Multi-size screening amounts

  constructor(opts: ArbDetectorOptions) {
    // Default sizes: [1, 10, 100] KNTQ (with 18 decimals)
    this.sizes = opts.sizes ?? [
      10n ** 18n,        // 1 KNTQ
      10n ** 19n,        // 10 KNTQ
      10n ** 20n,        // 100 KNTQ
    ];

    this.opts = {
      minEdgeBpsScreen: 5,
      minEdgeBpsConfirm: 10,
      minProfitAbs: 0n,
      topKScreen: 3,
      maxConfirmPerBlock: 1,
      allowMultiPerBlock: false,
      profitKeepPpm: 800000, // 80%
      gasBufferKntq: 0n,
      execBufferBps: opts.execBufferBps ?? 10, // 0.10%
      sizes: this.sizes,
      ...opts
    } as typeof this.opts;

    this.state = {
      startedAtMs: null,
      ticksProcessed: 0,
      candidatesScreened: 0,
      candidatesConfirmed: 0,
      txsSubmitted: 0,
      errorsCount: 0
    };

    this.poolRefs = new Map();
    
    // Initialize pools immediately (no async needed)
    this.initialize();
  }

  /**
   * Initialize pool references from static pool list
   */
  initialize(): void {
    let executionEnabledCount = 0;

    for (const poolInput of this.opts.pools) {
      // Skip non-V3/Algebra pools for now
      if (poolInput.family !== 'univ3' && poolInput.family !== 'algebra') {
        continue;
      }

      const poolRef: PoolRef = {
        address: poolInput.address,
        family: poolInput.family,
        token0: poolInput.token0,
        token1: poolInput.token1,
        fee: poolInput.fee,
        algebraDeployer: poolInput.deployer,
        router: poolInput.router as Address | undefined,
        routerType: poolInput.routerType as RouterType | undefined,
        executionDisabled: false,
      };

      // If router/routerType pre-resolved, mark as execution-enabled
      if (poolRef.router && poolRef.routerType) {
        executionEnabledCount++;
      }

      this.poolRefs.set(poolInput.address.toLowerCase() as Address, poolRef);
    }

    this.opts.log?.({ 
      poolsScreening: this.poolRefs.size,
      poolsExecutionEnabled: executionEnabledCount
    }, 'ArbDetector initialized');
  }

  /**
   * Handle BlockClock tick - run screening pipeline
   */
  async handleTick(tick: BlockTick): Promise<void> {
    // Skip reorgs and duplicates
    if (tick.isReorg || tick.isDuplicate) {
      return;
    }

    // Prevent overlap
    if (this.busy) {
      this.opts.log?.({ block: tick.blockNumber.toString() }, 'Skipping tick (busy)');
      return;
    }

    // Prevent multiple txs per block
    if (this.lastTxBlock === tick.blockNumber) {
      return;
    }

    this.busy = true;
    this.state.ticksProcessed++;
    this.state.lastTickBlock = tick.blockNumber;

    try {
      // Get latest pool snapshots (no RPC)
      const snapshots = this.getPoolSnapshots();

      // Screen candidates
      const screenResult = this.screenCandidates(snapshots, tick.blockNumber);
      const { candidates, quotesAttempted, quotesFailed, errorCounts, firstFailSample, bestCandidate } = screenResult;
      this.state.candidatesScreened += candidates.length;

      // Log best candidate details (rate-limited)
      if (bestCandidate) {
        const now = Date.now();
        const candidateKey = `${bestCandidate.poolA}-${bestCandidate.poolB}-${bestCandidate.midToken}`;
        const shouldLogBest = 
          this.lastBestCandidateKey !== candidateKey || // Best pair changed
          (!this.lastBestCandidateLogAt || now - this.lastBestCandidateLogAt > 10000); // 10s rate limit

        if (shouldLogBest) {
          // Log BEST_BREAKDOWN with fee-adjusted values (no haircuts)
          this.opts.log?.({
            block: tick.blockNumber.toString(),
            poolA: bestCandidate.poolA,
            poolB: bestCandidate.poolB,
            midToken: bestCandidate.midToken,
            sizeLabel: bestCandidate.sizeLabel,
            amountIn: bestCandidate.amountIn.toString(),
            leg1: {
              outRaw: bestCandidate.leg1Breakdown?.outRaw?.toString(),
              feeTier: bestCandidate.leg1Breakdown?.feeTier,
              feePpm: bestCandidate.leg1Breakdown?.feePpm,
              feeSource: bestCandidate.leg1Breakdown?.feeSource,
              feeModel: bestCandidate.leg1Breakdown?.feeModel
            },
            leg2: {
              outRaw: bestCandidate.leg2Breakdown?.outRaw?.toString(),
              feeTier: bestCandidate.leg2Breakdown?.feeTier,
              feePpm: bestCandidate.leg2Breakdown?.feePpm,
              feeSource: bestCandidate.leg2Breakdown?.feeSource,
              feeModel: bestCandidate.leg2Breakdown?.feeModel
            },
            outMidRaw: bestCandidate.outMid.toString(),
            outKntq2Raw: bestCandidate.outKntq2.toString(),
            profitRaw: bestCandidate.profit.toString(),
            edgeRawBps: Number(bestCandidate.edgeBps)
          }, '[BEST_BREAKDOWN]');

          this.opts.log?.({
            poolA: bestCandidate.poolA,
            poolB: bestCandidate.poolB,
            midToken: bestCandidate.midToken,
            amountIn: bestCandidate.amountIn.toString(),
            outMid: bestCandidate.outMid.toString(),
            outKntq2: bestCandidate.outKntq2.toString(),
            profit: bestCandidate.profit.toString(),
            edgeBps: Number(bestCandidate.edgeBps),
            snapBlockA: bestCandidate.snapBlockA.toString(),
            snapBlockB: bestCandidate.snapBlockB.toString(),
            sqrtPA: bestCandidate.sqrtPA,
            sqrtPB: bestCandidate.sqrtPB,
            sizeLabel: bestCandidate.sizeLabel
          }, '[TICK_BEST]');
          this.lastBestCandidateLogAt = now;
          this.lastBestCandidateKey = candidateKey;
        }
      }

      if (candidates.length === 0) {
        // Log reason summary (once per minute)
        const now = Date.now();
        if (!this.lastReasonLogAt || now - this.lastReasonLogAt > 60000) {
          const { reason, bestEdgeBps, pairsEvaluated } = this.getScreeningFailureReason(snapshots);
          
          // Get top 3 error codes
          const topErrors = Object.entries(errorCounts)
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([code, count]) => ({ code, count }));

          const logObj: any = {
            block: tick.blockNumber.toString(),
            reason,
            pairsEvaluated,
            quotesAttempted,
            quotesFailed,
            bestEdgeBps: bestEdgeBps !== null ? Number(bestEdgeBps) : null,
            poolsTracked: this.poolRefs.size,
            snapshotsAvailable: snapshots.size
          };

          if (topErrors.length > 0) {
            logObj.topErrors = topErrors;
          }

          this.opts.log?.(logObj, '[TICK] screened=0');
          this.lastReasonLogAt = now;
        }

        // Log sample if needed (rate-limited)
        if (firstFailSample && quotesFailed > 0) {
          const now = Date.now();
          const shouldLog = 
            quotesFailed === quotesAttempted || // Total failure
            (this.lastSampleCode !== firstFailSample.code) || // New error code
            (!this.lastSampleLoggedAtMs || now - this.lastSampleLoggedAtMs > 5000); // 5s rate limit

          if (shouldLog) {
            this.opts.log?.(firstFailSample, '[QUOTE_FAIL_SAMPLE]');
            this.lastSampleLoggedAtMs = now;
            this.lastSampleCode = firstFailSample.code;
          }
        }

        return;
      }

      // Confirm top candidates
      const confirmed = await this.confirmCandidates(candidates, tick.blockNumber);
      this.state.candidatesConfirmed += confirmed.length;

      if (confirmed.length === 0) {
        this.opts.log?.({ 
          block: tick.blockNumber.toString(), 
          screened: candidates.length,
          bestEdge: candidates[0]?.estEdgeBps.toString() 
        }, '[TICK] screened confirmed=0');
        return;
      }

      // Execute best confirmed candidate
      const best = confirmed[0];
      await this.executeCandidate(best, tick.blockNumber);
      this.state.txsSubmitted++;
      this.lastTxBlock = tick.blockNumber;

      this.opts.log?.({ 
        block: tick.blockNumber.toString(),
        screened: candidates.length,
        confirmed: confirmed.length,
        profit: best.profit.toString(),
        edgeBps: best.edgeBps.toString()
      }, '[TICK] tx submitted');

    } catch (e) {
      this.state.errorsCount++;
      this.opts.log?.({ error: (e as Error).message, block: tick.blockNumber.toString() }, 'Tick error');
    } finally {
      this.busy = false;
    }
  }

  /**
   * Get pool snapshots from PoolStateStore (no RPC)
   */
  private getPoolSnapshots(): Map<Address, PoolSnapshot> {
    const snapshots = new Map<Address, PoolSnapshot>();
    const allStates = this.opts.poolStateStore.getAll();

    for (const state of allStates) {
      const poolLower = state.pool.toLowerCase() as Address;
      if (!this.poolRefs.has(poolLower)) continue;

      if (state.kind === 'v3' || state.kind === 'algebra') {
        if (state.sqrtPriceX96) {
          snapshots.set(poolLower, {
            pool: state.pool,
            kind: state.kind,
            blockNumber: state.blockNumber,
            sqrtPriceX96: state.sqrtPriceX96,
            feePpm: state.feePpm // Both v3 and algebra have feePpm from snapshot
          });
        }
      } else if (state.kind === 'v2') {
        if (state.reserve0 && state.reserve1) {
          snapshots.set(poolLower, {
            pool: state.pool,
            kind: 'v2',
            blockNumber: state.blockNumber,
            reserve0: state.reserve0,
            reserve1: state.reserve1
          });
        }
      }
    }

    return snapshots;
  }

  /**
   * Screen candidates using local spot quotes with multi-size support
   */
  private screenCandidates(
    snapshots: Map<Address, PoolSnapshot>,
    blockNumber: bigint
  ): {
    candidates: Candidate[];
    quotesAttempted: number;
    quotesFailed: number;
    errorCounts: Record<string, number>;
    firstFailSample: QuoteFailSample | null;
    bestCandidate: BestCandidateDetail | null;
  } {
    const candidates: Candidate[] = [];
    const poolList = Array.from(this.poolRefs.values());
    let quotesAttempted = 0;
    let quotesFailed = 0;
    const errorCounts: Record<string, number> = {};
    let firstFailSample: QuoteFailSample | null = null;
    let bestCandidate: BestCandidateDetail | null = null;
    let bestEdgeBps: bigint | null = null;

    const bump = (code: string) => {
      errorCounts[code] = (errorCounts[code] ?? 0) + 1;
    };

    // For each ordered pair (A, B)
    for (let i = 0; i < poolList.length; i++) {
      for (let j = 0; j < poolList.length; j++) {
        if (i === j) continue;

        const buyPool = poolList[i];
        const sellPool = poolList[j];

        // Find common tokenMid
        const tokenMid = this.findCommonToken(buyPool, sellPool);
        if (!tokenMid) continue;

        // Get snapshots with debug assertions
        const buyPoolLower = buyPool.address.toLowerCase() as Address;
        const sellPoolLower = sellPool.address.toLowerCase() as Address;
        const buySnapshot = snapshots.get(buyPoolLower);
        const sellSnapshot = snapshots.get(sellPoolLower);
        
        if (!buySnapshot || !sellSnapshot) continue;

        // Debug assertion: ensure snapshot addresses match pool addresses
        if (process.env.NODE_ENV === 'development' || process.env.DEBUG) {
          if (buySnapshot.pool.toLowerCase() !== buyPoolLower) {
            throw new Error(`Snapshot pool mismatch: expected ${buyPoolLower}, got ${buySnapshot.pool.toLowerCase()}`);
          }
          if (sellSnapshot.pool.toLowerCase() !== sellPoolLower) {
            throw new Error(`Snapshot pool mismatch: expected ${sellPoolLower}, got ${sellSnapshot.pool.toLowerCase()}`);
          }
        }

        // Skip if not V3/Algebra (V2 not implemented yet)
        if (buySnapshot.kind !== 'v3' && buySnapshot.kind !== 'algebra') continue;
        if (sellSnapshot.kind !== 'v3' && sellSnapshot.kind !== 'algebra') continue;
        if (!buySnapshot.sqrtPriceX96 || !sellSnapshot.sqrtPriceX96) continue;

        // Multi-size screening: try each size and keep the best edge for this pair
        let bestSizeResult: {
          amountIn: bigint;
          outMid: bigint;
          outKntq2: bigint;
          profit: bigint;
          edgeBps: bigint;
          sizeLabel: string;
          leg1Breakdown: QuoteBreakdown;
          leg2Breakdown: QuoteBreakdown;
        } | null = null;

        for (const size of this.sizes) {
          // Quote leg 1: KNTQ -> tokenMid (buyPool)
          quotesAttempted++;
          const q1 = this.safeQuoteSpot(
            buyPool,
            buySnapshot,
            this.opts.kntqAddress,
            tokenMid,
            size
          );

          if (!q1.ok || q1.outRaw === undefined) {
            quotesFailed++;
            bump(q1.errCode || 'ERR_UNKNOWN');
            if (!firstFailSample) {
              firstFailSample = {
                pool: buyPool.address,
                family: buyPool.family,
                tokenIn: this.opts.kntqAddress,
                tokenOut: tokenMid,
                poolToken0: buyPool.token0,
                poolToken1: buyPool.token1,
                amountIn: size.toString(),
                sqrtPriceX96: buySnapshot.sqrtPriceX96?.toString(),
                snapBlock: buySnapshot.blockNumber.toString(),
                code: q1.errCode || 'ERR_UNKNOWN',
                msg: q1.errMsg || ''
              };
            }
            continue; // Try next size
          }

          // Quote leg 2: tokenMid -> KNTQ (sellPool)
          quotesAttempted++;
          const q2 = this.safeQuoteSpot(
            sellPool,
            sellSnapshot,
            tokenMid,
            this.opts.kntqAddress,
            q1.outRaw
          );

          if (!q2.ok || q2.outRaw === undefined) {
            quotesFailed++;
            bump(q2.errCode || 'ERR_UNKNOWN');
            if (!firstFailSample) {
              firstFailSample = {
                pool: sellPool.address,
                family: sellPool.family,
                tokenIn: tokenMid,
                tokenOut: this.opts.kntqAddress,
                poolToken0: sellPool.token0,
                poolToken1: sellPool.token1,
                amountIn: q1.outRaw.toString(),
                sqrtPriceX96: sellSnapshot.sqrtPriceX96?.toString(),
                snapBlock: sellSnapshot.blockNumber.toString(),
                code: q2.errCode || 'ERR_UNKNOWN',
                msg: q2.errMsg || ''
              };
            }
            continue; // Try next size
          }

          // Compute profit and edge (signed, not abs)
          const profit = q2.outRaw - size; // Can be negative
          const edgeBps = (profit * 10000n) / size; // Signed edge in basis points

          // Track best size for this pair (by edgeBps, not profit)
          if (bestSizeResult === null || edgeBps > bestSizeResult.edgeBps) {
            bestSizeResult = {
              amountIn: size,
              outMid: q1.outRaw,
              outKntq2: q2.outRaw,
              profit,
              edgeBps,
              sizeLabel: (Number(size) / 1e18).toString(),
              leg1Breakdown: q1,
              leg2Breakdown: q2
            };
          }
        }

        // If we found a valid result for this pair, process it
        if (bestSizeResult) {
          // Track overall best candidate (by edgeBps, can be negative)
          if (bestEdgeBps === null || bestSizeResult.edgeBps > bestEdgeBps) {
            bestEdgeBps = bestSizeResult.edgeBps;
            bestCandidate = {
              poolA: buyPool.address,
              poolB: sellPool.address,
              midToken: tokenMid,
              amountIn: bestSizeResult.amountIn,
              outMid: bestSizeResult.outMid,
              outKntq2: bestSizeResult.outKntq2,
              profit: bestSizeResult.profit,
              edgeBps: bestSizeResult.edgeBps,
              snapBlockA: buySnapshot.blockNumber,
              snapBlockB: sellSnapshot.blockNumber,
              sqrtPA: buySnapshot.sqrtPriceX96?.toString(),
              sqrtPB: sellSnapshot.sqrtPriceX96?.toString(),
              sizeLabel: bestSizeResult.sizeLabel,
              leg1Breakdown: bestSizeResult.leg1Breakdown,
              leg2Breakdown: bestSizeResult.leg2Breakdown
            };
          }

          // Only add to candidates if it meets threshold and is profitable
          if (bestSizeResult.edgeBps >= BigInt(this.opts.minEdgeBpsScreen) && bestSizeResult.profit > 0n) {
            candidates.push({
              buyPool,
              sellPool,
              tokenMid,
              amountIn: bestSizeResult.amountIn,
              estAmountOut: bestSizeResult.outKntq2,
              estProfit: bestSizeResult.profit,
              estEdgeBps: bestSizeResult.edgeBps,
              screenBlock: blockNumber
            });
          }
        }
      }
    }

    // Sort by profit desc, take top K
    candidates.sort((a, b) => {
      if (b.estProfit > a.estProfit) return 1;
      if (b.estProfit < a.estProfit) return -1;
      return 0;
    });

    return {
      candidates: candidates.slice(0, this.opts.topKScreen),
      quotesAttempted,
      quotesFailed,
      errorCounts,
      firstFailSample,
      bestCandidate
    };
  }

  /**
   * Determine zeroForOne direction from token addresses
   */
  private getZeroForOne(poolRef: PoolRef, tokenIn: Address, tokenOut: Address): boolean {
    const tokenInLower = tokenIn.toLowerCase();
    const tokenOutLower = tokenOut.toLowerCase();
    const token0Lower = poolRef.token0.toLowerCase();
    const token1Lower = poolRef.token1.toLowerCase();
    
    // zeroForOne = true means token0 -> token1
    if (tokenInLower === token0Lower && tokenOutLower === token1Lower) {
      return true;
    }
    if (tokenInLower === token1Lower && tokenOutLower === token0Lower) {
      return false;
    }
    
    // Fallback: if tokenIn is token0, then zeroForOne = true
    // This shouldn't happen if tokens are correct, but handle gracefully
    return tokenInLower === token0Lower;
  }

  /**
   * Apply swap fee to amountIn (returns amountInLessFee)
   * @param amountIn Input amount
   * @param feePpm Fee in parts per million (0-999999)
   * @returns amountIn * (1_000_000 - feePpm) / 1_000_000
   */
  private applySwapFee(amountIn: bigint, feePpm: number): bigint {
    if (feePpm < 0 || feePpm >= 1_000_000) {
      throw new Error(`Invalid feePpm: ${feePpm} (must be 0-999999)`);
    }
    if (feePpm === 0) {
      return amountIn;
    }
    return (amountIn * BigInt(1_000_000 - feePpm)) / 1_000_000n;
  }

  /**
   * Safe local quote with error handling (never throws)
   * Returns QuoteBreakdown with fee-adjusted spot output (fee applied before spot math, no haircut)
   */
  private safeQuoteSpot(
    poolRef: PoolRef,
    snapshot: PoolSnapshot,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint
  ): QuoteBreakdown {
    // Normalize addresses
    const tokenInLower = tokenIn.toLowerCase();
    const tokenOutLower = tokenOut.toLowerCase();
    const poolToken0Lower = poolRef.token0.toLowerCase();
    const poolToken1Lower = poolRef.token1.toLowerCase();

    // Validate snapshot exists
    if (!snapshot) {
      return { ok: false, errCode: 'ERR_NO_SNAPSHOT', errMsg: 'Snapshot missing' };
    }

    // Validate amountIn
    if (typeof amountIn !== 'bigint' || amountIn <= 0n) {
      return { ok: false, errCode: 'ERR_BAD_AMOUNT_IN', errMsg: `Invalid amountIn: ${amountIn}` };
    }

    // Validate tokens are different
    if (tokenInLower === tokenOutLower) {
      return { ok: false, errCode: 'ERR_SAME_TOKEN', errMsg: 'tokenIn === tokenOut' };
    }

    // Validate tokens are in pool
    const hasTokenIn = tokenInLower === poolToken0Lower || tokenInLower === poolToken1Lower;
    const hasTokenOut = tokenOutLower === poolToken0Lower || tokenOutLower === poolToken1Lower;
    if (!hasTokenIn || !hasTokenOut) {
      return {
        ok: false,
        errCode: 'ERR_TOKEN_MISMATCH',
        errMsg: `Pool tokens: ${poolRef.token0.slice(0, 6)}/${poolRef.token1.slice(0, 6)}, requested: ${tokenIn.slice(0, 6)}/${tokenOut.slice(0, 6)}`
      };
    }

    // Validate snapshot kind
    if (snapshot.kind !== 'v3' && snapshot.kind !== 'algebra') {
      return { ok: false, errCode: 'ERR_UNSUPPORTED_FAMILY', errMsg: `Family: ${snapshot.kind}` };
    }

    // Validate sqrtPriceX96
    if (snapshot.sqrtPriceX96 === undefined) {
      return { ok: false, errCode: 'ERR_NO_SQRT_PRICE', errMsg: 'sqrtPriceX96 missing' };
    }
    if (typeof snapshot.sqrtPriceX96 !== 'bigint') {
      return { ok: false, errCode: 'ERR_BAD_SQRT_PRICE_TYPE', errMsg: `sqrtPriceX96 type: ${typeof snapshot.sqrtPriceX96}` };
    }
    if (snapshot.sqrtPriceX96 === 0n) {
      return { ok: false, errCode: 'ERR_BAD_SQRT_PRICE_ZERO', errMsg: 'sqrtPriceX96 is zero' };
    }

    // Determine direction
    const zeroForOne = this.getZeroForOne(poolRef, tokenIn, tokenOut);

    // Get pool metadata for fee tier (best-effort, no RPC calls)
    const metadata = getPoolMetadata(poolRef.address);
    const feeTier = metadata?.fee ?? poolRef.fee;

    // Determine fee model and feePpm
    let feeModel: string;
    let feePpm: number;
    let feeSource: 'snapshot' | 'metadata' | 'fallback';

    if (poolRef.family === 'algebra') {
      feeModel = 'algebra_dynamic';
      // For Algebra: use feePpm from snapshot if available, otherwise fallback
      if (snapshot.feePpm !== undefined) {
        feePpm = snapshot.feePpm;
        feeSource = 'snapshot';
      } else {
        feePpm = ALGEBRA_FEE_FALLBACK_PPM;
        feeSource = 'fallback';
      }
    } else if (poolRef.family === 'univ3') {
      feeModel = 'univ3_feeTier';
      // For UniV3: prefer feePpm from snapshot (read from pool contract), otherwise use metadata/poolRef.fee
      // UniV3 fee tier values: 500 = 0.05% = 500 ppm, 2000 = 0.2% = 2000 ppm, 3000 = 0.3% = 3000 ppm, 10000 = 1% = 10000 ppm
      if (snapshot.feePpm !== undefined) {
        feePpm = snapshot.feePpm;
        feeSource = 'snapshot';
      } else if (feeTier !== undefined && feeTier > 0) {
        feePpm = feeTier;
        feeSource = 'metadata';
      } else {
        // Should not happen for configured pools, but handle gracefully
        feePpm = 0;
        feeSource = 'fallback';
      }
    } else {
      feeModel = 'unknown';
      feePpm = 0;
      feeSource = 'fallback';
    }

    // Perform quote with bigint math (multiply first, divide last to avoid truncation)
    try {
      // Apply swap fee to amountIn BEFORE spot price math
      const amountInAfterFee = this.applySwapFee(amountIn, feePpm);

      const Q96 = 1n << 96n;
      const Q192 = 1n << 192n;
      const sqrtP = snapshot.sqrtPriceX96;
      
      // Compute sqrtP^2 (no division yet to avoid truncation)
      const sqrtP2 = sqrtP * sqrtP;
      
      // Compute fee-adjusted spot output (using amountInAfterFee)
      let outRaw: bigint;
      if (zeroForOne) {
        // token0 -> token1: amountOut = amountInAfterFee * (sqrtP^2 / Q96^2)
        // Multiply first: amountOut = (amountInAfterFee * sqrtP^2) / Q96^2
        // But we want result in token1 units, so we need to divide by Q96^2 = Q192
        outRaw = (amountInAfterFee * sqrtP2) / Q192;
      } else {
        // token1 -> token0: amountOut = amountInAfterFee * (Q96^2 / sqrtP^2)
        // Protect against division by zero
        if (sqrtP2 === 0n) {
          return { ok: false, errCode: 'ERR_DIV0_PRICE', errMsg: 'sqrtP^2 is zero' };
        }
        // Multiply first: amountOut = (amountInAfterFee * Q192) / sqrtP^2
        outRaw = (amountInAfterFee * Q192) / sqrtP2;
      }

      if (outRaw < 0n) {
        return { ok: false, errCode: 'ERR_NEGATIVE_OUTPUT', errMsg: `amountOut: ${outRaw}`, outRaw };
      }
      if (outRaw === 0n) {
        return { ok: false, errCode: 'ERR_ZERO_OUTPUT', errMsg: `amountOut is zero (amountIn: ${amountIn}, sqrtP: ${sqrtP})`, outRaw };
      }

      return {
        ok: true,
        outRaw,
        // For UniV3, feeTier should match feePpm (use snapshot value, not hardcoded config)
        feeTier: poolRef.family === 'univ3' ? feePpm : undefined,
        feePpm,
        feeSource,
        feeModel
      };
    } catch (e: any) {
      return {
        ok: false,
        errCode: 'ERR_QUOTE_EXCEPTION',
        errMsg: e?.message?.slice(0, 100) || String(e)
      };
    }
  }

  /**
   * Quote locally (no RPC) - legacy wrapper for backward compatibility
   */
  private quoteLocal(
    poolRef: PoolRef,
    snapshot: PoolSnapshot,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    zeroForOne: boolean
  ): bigint {
    const result = this.safeQuoteSpot(poolRef, snapshot, tokenIn, tokenOut, amountIn);
    return result.ok && result.outRaw !== undefined ? result.outRaw : 0n;
  }

  /**
   * Find common token between two pools (excluding KNTQ)
   */
  private findCommonToken(poolA: PoolRef, poolB: PoolRef): Address | null {
    const kntqLower = this.opts.kntqAddress.toLowerCase();
    const a0 = poolA.token0.toLowerCase();
    const a1 = poolA.token1.toLowerCase();
    const b0 = poolB.token0.toLowerCase();
    const b1 = poolB.token1.toLowerCase();

    // Check if token0 of A matches token0 or token1 of B (and not KNTQ)
    if (a0 === b0 && a0 !== kntqLower) return poolA.token0;
    if (a0 === b1 && a0 !== kntqLower) return poolA.token0;

    // Check if token1 of A matches token0 or token1 of B (and not KNTQ)
    if (a1 === b0 && a1 !== kntqLower) return poolA.token1;
    if (a1 === b1 && a1 !== kntqLower) return poolA.token1;

    return null;
  }

  /**
   * Confirm candidates using on-chain quoter
   */
  private async confirmCandidates(candidates: Candidate[], blockNumber: bigint): Promise<ConfirmedCandidate[]> {
    const confirmed: ConfirmedCandidate[] = [];
    const maxConfirm = this.opts.maxConfirmPerBlock;

    for (let i = 0; i < candidates.length && i < maxConfirm; i++) {
      const candidate = candidates[i];

      try {
        // Skip if pool execution is disabled
        if (candidate.buyPool.executionDisabled || candidate.sellPool.executionDisabled) {
          continue;
        }

        // Quote leg 1: KNTQ -> tokenMid
        let quote1Out: bigint;
        try {
          quote1Out = await quoteSwap(
            this.opts.publicClient,
            candidate.buyPool,
            this.opts.kntqAddress,
            candidate.tokenMid,
            candidate.amountIn
          );
        } catch (e: any) {
          // Mark pool as execution disabled if resolution fails
          if (!candidate.buyPool.router || !candidate.buyPool.routerType) {
            candidate.buyPool.executionDisabled = true;
            this.opts.log?.({ pool: candidate.buyPool.address, error: e.message?.slice(0, 60) }, 'Pool execution disabled (router resolution failed)');
          }
          throw e;
        }

        // Quote leg 2: tokenMid -> KNTQ
        let quote2Out: bigint;
        try {
          quote2Out = await quoteSwap(
            this.opts.publicClient,
            candidate.sellPool,
            candidate.tokenMid,
            this.opts.kntqAddress,
            quote1Out
          );
        } catch (e: any) {
          // Mark pool as execution disabled if resolution fails
          if (!candidate.sellPool.router || !candidate.sellPool.routerType) {
            candidate.sellPool.executionDisabled = true;
            this.opts.log?.({ pool: candidate.sellPool.address, error: e.message?.slice(0, 60) }, 'Pool execution disabled (router resolution failed)');
          }
          throw e;
        }

        // Compute profit
        const profit = quote2Out > candidate.amountIn ? quote2Out - candidate.amountIn : 0n;
        const edgeBps = (profit * 10000n) / candidate.amountIn;

        // Check thresholds
        if (edgeBps < BigInt(this.opts.minEdgeBpsConfirm)) continue;
        if (profit < this.opts.minProfitAbs) continue;

        // Compute minProfit with safety margin
        let minProfit: bigint;
        if (this.opts.gasBufferKntq > 0n) {
          minProfit = profit > this.opts.gasBufferKntq ? profit - this.opts.gasBufferKntq : 0n;
        } else {
          minProfit = (profit * BigInt(this.opts.profitKeepPpm)) / 1000000n;
        }

        // Deadline: now + 2 seconds
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 2);

        confirmed.push({
          candidate,
          quote1Out,
          quote2Out,
          profit,
          edgeBps,
          minProfit,
          deadline
        });

        // Stop after first if not allowing multiple
        if (!this.opts.allowMultiPerBlock) break;

      } catch (e) {
        this.opts.log?.({ 
          error: (e as Error).message, 
          buyPool: candidate.buyPool.address,
          sellPool: candidate.sellPool.address
        }, 'Confirm failed');
        // Continue to next candidate
      }
    }

    return confirmed;
  }

  /**
   * Execute confirmed candidate via SimpleArbitrage contract
   */
  private async executeCandidate(confirmed: ConfirmedCandidate, blockNumber: bigint): Promise<void> {
    // Compute amountOutMinimum with execution buffer (even in dry-run to log it)
    const execBufferBps = this.opts.execBufferBps;
    if (execBufferBps < 0 || execBufferBps >= 10000) {
      throw new Error(`Invalid execBufferBps: ${execBufferBps} (must be 0-9999)`);
    }

    let amountOutMinimum1: bigint;
    let amountOutMinimum2: bigint;
    if (confirmed.quote1Out === 0n || confirmed.quote2Out === 0n) {
      this.opts.log?.({ quote1Out: confirmed.quote1Out.toString(), quote2Out: confirmed.quote2Out.toString() }, '[EXECUTE] quote output is zero, skipping');
      return;
    }
    amountOutMinimum1 = (confirmed.quote1Out * BigInt(10000 - execBufferBps)) / 10000n;
    amountOutMinimum2 = (confirmed.quote2Out * BigInt(10000 - execBufferBps)) / 10000n;
    if (amountOutMinimum1 === 0n || amountOutMinimum2 === 0n) {
      this.opts.log?.({ 
        quote1Out: confirmed.quote1Out.toString(),
        quote2Out: confirmed.quote2Out.toString(),
        amountOutMinimum1: amountOutMinimum1.toString(),
        amountOutMinimum2: amountOutMinimum2.toString(),
        execBufferBps
      }, '[EXECUTE] amountOutMinimum is zero, skipping');
      return;
    }

    if (!this.opts.walletClient) {
      this.opts.log?.({ 
        profit: confirmed.profit.toString(),
        edgeBps: confirmed.edgeBps.toString(),
        block: blockNumber.toString(),
        execBufferBps,
        quote1Out: confirmed.quote1Out.toString(),
        quote2Out: confirmed.quote2Out.toString(),
        amountOutMinimum1: amountOutMinimum1.toString(),
        amountOutMinimum2: amountOutMinimum2.toString()
      }, '[EXECUTE] skipped (no walletClient - dry run mode)');
      return;
    }

    const { candidate } = confirmed;

    // Resolve router info for both pools
    const execInfo1 = resolvePoolExecutionInfo(candidate.buyPool);
    const execInfo2 = resolvePoolExecutionInfo(candidate.sellPool);
    if (!execInfo1 || !execInfo2) {
      throw new Error(`Cannot resolve router info for execution`);
    }

    // Encode swap 1
    const swapData1 = this.encodeSwap(
      candidate.buyPool,
      this.opts.kntqAddress,
      candidate.tokenMid,
      candidate.amountIn,
      amountOutMinimum1,
      this.opts.arbContract
    );

    // Encode swap 2
    const swapData2 = this.encodeSwap(
      candidate.sellPool,
      candidate.tokenMid,
      this.opts.kntqAddress,
      confirmed.quote1Out,
      amountOutMinimum2,
      this.opts.arbContract
    );

    // Encode executeArbitrageWithTransfer
    const arbAbi = [
      {
        name: 'executeArbitrageWithTransfer',
        type: 'function',
        stateMutability: 'nonpayable',
        inputs: [
          { name: 'inputToken', type: 'address' },
          { name: 'inputAmount', type: 'uint256' },
          { name: 'profitToken', type: 'address' },
          { name: 'minProfit', type: 'uint256' },
          { name: 'allowLoss', type: 'bool' },
          { name: 'deadline', type: 'uint256' },
          { name: 'router1', type: 'address' },
          { name: 'swapData1', type: 'bytes' },
          { name: 'router2', type: 'address' },
          { name: 'swapData2', type: 'bytes' },
        ],
        outputs: [{ name: 'profit', type: 'int256' }]
      }
    ] as const;

    const calldata = encodeFunctionData({
      abi: arbAbi,
      functionName: 'executeArbitrageWithTransfer',
      args: [
        this.opts.kntqAddress, // inputToken
        candidate.amountIn, // inputAmount
        this.opts.kntqAddress, // profitToken
        confirmed.minProfit, // minProfit
        false, // allowLoss
        confirmed.deadline, // deadline
        execInfo1.router, // router1
        swapData1, // swapData1
        execInfo2.router, // router2
        swapData2 // swapData2
      ]
    });

    // Submit tx
    const account = this.opts.walletClient.account;
    if (!account) {
      throw new Error('walletClient.account is required');
    }
    const hash = await this.opts.walletClient.sendTransaction({
      account,
      chain: this.opts.walletClient.chain,
      to: this.opts.arbContract,
      data: calldata,
      value: 0n
    });

    this.opts.log?.({ 
      txHash: hash,
      profit: confirmed.profit.toString(),
      minProfit: confirmed.minProfit.toString(),
      block: blockNumber.toString(),
      execBufferBps: this.opts.execBufferBps,
      quote1Out: confirmed.quote1Out.toString(),
      quote2Out: confirmed.quote2Out.toString(),
      amountOutMinimum1: amountOutMinimum1.toString(),
      amountOutMinimum2: amountOutMinimum2.toString()
    }, '[EXECUTE] tx submitted');
  }

  /**
   * Encode swap calldata for router
   */
  private encodeSwap(
    poolRef: PoolRef,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    amountOutMinimum: bigint,
    recipient: Address
  ): Hex {
    // Resolve router info lazily
    const execInfo = resolvePoolExecutionInfo(poolRef);
    if (!execInfo) {
      throw new Error(`Cannot resolve router for pool ${poolRef.address}`);
    }

    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300); // 5 min default

    switch (execInfo.routerType) {
      case 'v3_tuple':
        return encodeV3SwapTuple({
          tokenIn,
          tokenOut,
          fee: poolRef.fee || 3000,
          recipient,
          amountIn,
          amountOutMinimum,
          deadline
        });

      case 'v3_flat':
        return encodeV3SwapFlat({
          tokenIn,
          tokenOut,
          fee: poolRef.fee || 3000,
          recipient,
          amountIn,
          amountOutMinimum,
          deadline
        });

      case 'algebra': {
        const algebraDeployer = execInfo.algebraDeployer || '0x0000000000000000000000000000000000000000';
        return encodeAlgebraSwap({
          tokenIn,
          tokenOut,
          deployer: algebraDeployer,
          recipient,
          amountIn,
          amountOutMinimum,
          deadline
        });
      }

      default:
        throw new Error(`Unsupported router type: ${execInfo.routerType}`);
    }
  }

  /**
   * Get reason why screening returned 0 candidates
   */
  private getScreeningFailureReason(snapshots: Map<Address, PoolSnapshot>): {
    reason: string;
    bestEdgeBps: bigint | null;
    pairsEvaluated: number;
  } {
    if (this.poolRefs.size < 2) {
      return { reason: 'noPairs (need at least 2 pools)', bestEdgeBps: null, pairsEvaluated: 0 };
    }

    if (snapshots.size === 0) {
      return { reason: 'missingSnapshots (no pool states available)', bestEdgeBps: null, pairsEvaluated: 0 };
    }

    // Check if any pools have KNTQ
    const kntqLower = this.opts.kntqAddress.toLowerCase();
    let poolsWithKntq = 0;
    for (const poolRef of this.poolRefs.values()) {
      if (poolRef.token0.toLowerCase() === kntqLower || poolRef.token1.toLowerCase() === kntqLower) {
        poolsWithKntq++;
      }
    }

    if (poolsWithKntq < 2) {
      return { reason: 'noKntqTokenMatch (need at least 2 pools with KNTQ)', bestEdgeBps: null, pairsEvaluated: 0 };
    }

    // Evaluate all pairs to find best edge
    const poolList = Array.from(this.poolRefs.values());
    let validPairs = 0;
    let bestEdgeBps: bigint | null = null;
    let quotesAttempted = 0;
    let quotesFailed = 0;

    for (let i = 0; i < poolList.length; i++) {
      for (let j = 0; j < poolList.length; j++) {
        if (i === j) continue;

        const buyPool = poolList[i];
        const sellPool = poolList[j];
        const tokenMid = this.findCommonToken(buyPool, sellPool);
        if (!tokenMid) continue;

        const buySnapshot = snapshots.get(buyPool.address.toLowerCase() as Address);
        const sellSnapshot = snapshots.get(sellPool.address.toLowerCase() as Address);
        if (!buySnapshot || !sellSnapshot) continue;
        if (buySnapshot.kind !== 'v3' && buySnapshot.kind !== 'algebra') continue;
        if (sellSnapshot.kind !== 'v3' && sellSnapshot.kind !== 'algebra') continue;
        if (!buySnapshot.sqrtPriceX96 || !sellSnapshot.sqrtPriceX96) continue;

        validPairs++;

        // Quick quote to get edge using safe wrapper
        quotesAttempted++;
        const q1 = this.safeQuoteSpot(
          buyPool,
          buySnapshot,
          this.opts.kntqAddress,
          tokenMid,
          this.opts.amountIn
        );

        if (!q1.ok || q1.outRaw === undefined) {
          quotesFailed++;
          continue;
        }

        quotesAttempted++;
        const q2 = this.safeQuoteSpot(
          sellPool,
          sellSnapshot,
          tokenMid,
          this.opts.kntqAddress,
          q1.outRaw
        );

        if (!q2.ok || q2.outRaw === undefined) {
          quotesFailed++;
          continue;
        }

        // Compute profit and edge (signed, can be negative)
        const profit = q2.outRaw - this.opts.amountIn;
        const edgeBps = (profit * 10000n) / this.opts.amountIn;

        // Track best edge (even if negative) - we want the maximum edgeBps (highest, even if negative)
        if (bestEdgeBps === null || edgeBps > bestEdgeBps) {
          bestEdgeBps = edgeBps;
        }
      }
    }

    if (validPairs === 0) {
      return { reason: 'noValidPairs (no pairs with common token and valid snapshots)', bestEdgeBps: null, pairsEvaluated: 0 };
    }

    if (quotesAttempted === 0) {
      return { reason: 'quotesFailed (all quote attempts failed)', bestEdgeBps: null, pairsEvaluated: validPairs };
    }

    // Format bestEdgeBps for display (can be negative)
    const reason = bestEdgeBps === null 
      ? `quotesFailed (${quotesFailed}/${quotesAttempted} quotes failed)`
      : bestEdgeBps < BigInt(this.opts.minEdgeBpsScreen)
        ? `belowThreshold (best=${bestEdgeBps} bps, need ${this.opts.minEdgeBpsScreen} bps)`
        : `aboveThreshold (best=${bestEdgeBps} bps)`;

    return {
      reason,
      bestEdgeBps,
      pairsEvaluated: validPairs
    };
  }

  getState(): ArbDetectorState {
    return { ...this.state };
  }
}

