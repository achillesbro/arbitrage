/**
 * WhypeDetector - WHYPE-anchored arbitrage detection
 * 
 * Groups pools by tokenMid (non-WHYPE token) and finds best WHYPE->mid and mid->WHYPE legs.
 * Screening uses local math (no RPC), confirmation uses quoters for best candidate only.
 */

import { createPublicClient, type PublicClient, type WalletClient, encodeFunctionData, parseUnits, type Address, type Hex } from 'viem';
import type { BlockTick } from '../evm/blockClock.js';
import type { PoolStateStore, PoolState, PoolConfig } from '../evm/poolStateStore.js';
import { encodeV3SwapTuple, encodeV3SwapFlat, encodeAlgebraSwap, getRouterType, type RouterType, type V3SwapParams, type AlgebraSwapParams } from './encodeArbSwap.js';
import { getProfileByKey } from '../dex/registry.js';
import { getLockedProfile } from '../dex/profileLock.js';
import { getPoolMetadata } from '../dex/poolMetadataCache.js';
import { ALGEBRA_FEE_FALLBACK_PPM } from '../dex/policy.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export interface WhypePoolInput {
  address: Address;
  family: 'univ3' | 'algebra' | 'univ2';
  token0: Address;
  token1: Address;
  feeTier?: number; // For UniV3
  feePpm?: number; // Optional; prefer this if available
  router?: Address;
  routerType?: string;
  profileKey?: string;
  deployer?: Address; // For Algebra
}

export interface PoolRef {
  address: Address;
  family: 'univ3' | 'algebra' | 'univ2';
  token0: Address;
  token1: Address;
  fee?: number;
  feePpm?: number;
  router?: Address;
  routerType?: RouterType;
  profileKey?: string;
  algebraDeployer?: Address;
  executionDisabled?: boolean;
}

export interface PoolSnapshot {
  pool: Address;
  kind: 'v3' | 'algebra' | 'v2' | 'unknown';
  blockNumber: bigint;
  sqrtPriceX96?: bigint;
  reserve0?: bigint;
  reserve1?: bigint;
  feePpm?: number;
  feeModel?: 'univ3_feeTier' | 'algebra_dynamic' | 'unknown';
}

export interface WhypeDetectorConfig {
  whype: Address;
  amountIn: bigint;
  sizesWei?: bigint[]; // Multi-size screening sizes (default: [0.1, 0.3, 1, 3, 10] WHYPE in wei)
  minEdgeBpsScreen?: number;
  minEdgeBpsConfirm?: number;
  bufferBps?: number;
  log?: (obj: any, msg?: string) => void;
  debugGroups?: boolean; // Enable detailed group diagnostics
  fullPairs?: boolean; // If true, evaluate all pool pairs (brute force). Default: false (best-per-leg)
  topNQuoterConfirms?: number; // Number of top candidates to confirm with quoter (default: 5)
}

export interface ScreenResult {
  outRaw: bigint;
  feePpmUsed?: number;
  ok: boolean;
  errCode?: string;
  errMsg?: string;
}

export interface BestCandidate {
  poolA: PoolRef;
  poolB: PoolRef;
  tokenMid: Address;
  amountIn: bigint;
  outMidScreen: bigint;
  outWhypeScreen: bigint;
  profitScreen: bigint;
  edgeScreenBps: bigint; // Signed edge (can be negative)
  snapBlockA: bigint;
  snapBlockB: bigint;
  sqrtPA?: bigint;
  sqrtPB?: bigint;
  direction?: 'AB' | 'BA'; // 'AB' = poolA->poolB (WHYPE->mid via A, mid->WHYPE via B), 'BA' = reverse
}

export interface ConfirmedCandidate {
  candidate: BestCandidate;
  quote1Out: bigint;
  quote2Out: bigint;
  profitConfirm: bigint;
  edgeConfirmBps: bigint;
  minOut1: bigint;
  minOut2: bigint;
}

export interface WhypeDetectorState {
  ticksProcessed: number;
  groupsEvaluated: number;
  pairsEvaluated: number;
  candidatesScreened: number;
  candidatesConfirmed: number;
  txsSubmitted: number;
  errorsCount: number;
  quoterAttempts?: number;
  quoterSuccess?: number;
  quoterFail?: number;
}

// ═══════════════════════════════════════════════════════════════════════════════
// QUOTER HELPERS (reused from arbDetector.ts)
// ═══════════════════════════════════════════════════════════════════════════════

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

function resolvePoolExecutionInfo(poolRef: PoolRef): {
  router: Address;
  routerType: RouterType;
  profileKey: string;
  quoterV2: Address;
  quoterV1?: Address;
  algebraDeployer?: Address;
} | null {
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

function validatePoolExecutionInfo(
  poolRef: PoolRef,
  log?: (obj: any, msg?: string) => void
): { valid: boolean; reason?: string; details?: any } {
  const execInfo = resolvePoolExecutionInfo(poolRef);
  
  if (!execInfo) {
    const details = {
      pool: poolRef.address,
      family: poolRef.family,
      token0: poolRef.token0,
      token1: poolRef.token1,
      feeModel: poolRef.feePpm !== undefined ? (poolRef.family === 'algebra' ? 'algebra_dynamic' : 'univ3_feeTier') : 'unknown',
      profileKey: poolRef.profileKey || null,
      router: poolRef.router || null,
      routerType: poolRef.routerType || null,
    };
    
    let reason = 'Cannot resolve router/quoter';
    if (!poolRef.profileKey) {
      reason += ': missing profileKey (not in locked profiles)';
    } else if (!poolRef.router) {
      reason += ': missing router in profile';
    } else if (!poolRef.routerType) {
      reason += ': unknown routerType';
    }
    
    log?.({
      ...details,
      reason,
    }, '[WHYPE] pool execution info validation failed');
    
    return { valid: false, reason, details };
  }
  
  if (!execInfo.quoterV2 || execInfo.quoterV2 === '0x0000000000000000000000000000000000000000') {
    const details = {
      pool: poolRef.address,
      profileKey: execInfo.profileKey,
      router: execInfo.router,
      quoterV2: execInfo.quoterV2 || '0x0',
    };
    
    log?.({
      ...details,
      reason: 'No quoterV2 available in profile',
    }, '[WHYPE] pool execution info validation failed');
    
    return { valid: false, reason: 'No quoterV2 available', details };
  }
  
  return { valid: true };
}

async function quoteSwap(
  publicClient: PublicClient,
  poolRef: PoolRef,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint
): Promise<bigint> {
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

  if (routerType === 'algebra') {
    const algebraDeployer = execInfo.algebraDeployer || '0x0000000000000000000000000000000000000000';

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

    const v1Addr = quoterV1 || quoterV2;
    try {
      const result = await publicClient.readContract({
        address: v1Addr as Address,
        abi: QUOTER_V1_ABI,
        functionName: 'quoteExactInputSingle',
        args: [tokenIn, tokenOut, 0, amountIn, 0n],
      });
      return result as bigint;
    } catch (e: any) {
      errors.push(`Algebra V1: ${e.message?.slice(0, 60) || e}`);
    }
  }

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
    return (result as [bigint, bigint, number, bigint])[0];
  } catch (e: any) {
    errors.push(`V2: ${e.message?.slice(0, 60) || e}`);
  }

  if (quoterV1) {
    try {
      const result = await publicClient.readContract({
        address: quoterV1 as Address,
        abi: QUOTER_V1_ABI,
        functionName: 'quoteExactInputSingle',
        args: [tokenIn, tokenOut, fee, amountIn, 0n],
      });
      return result as bigint;
    } catch (e: any) {
      errors.push(`V1: ${e.message?.slice(0, 60) || e}`);
    }
  }

  throw new Error(`All quoter attempts failed: ${errors.join('; ')}`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// WHYPE DETECTOR
// ═══════════════════════════════════════════════════════════════════════════════

export class WhypeDetector {
  private config: Required<Omit<WhypeDetectorConfig, 'log' | 'debugGroups'>> & Pick<WhypeDetectorConfig, 'log' | 'debugGroups'>;
  private poolRefs: Map<Address, PoolRef>;
  private state: WhypeDetectorState;
  private busy = false;

  constructor(
    pools: WhypePoolInput[],
    private poolStateStore: PoolStateStore,
    private publicClient: PublicClient,
    private walletClient: WalletClient | undefined,
    private arbContract: Address,
    config: WhypeDetectorConfig
  ) {
    // Default sizes: [0.1, 0.3, 1, 3, 10] WHYPE in wei (18 decimals)
    const defaultSizes = [
      parseUnits('0.1', 18),
      parseUnits('0.3', 18),
      parseUnits('1', 18),
      parseUnits('3', 18),
      parseUnits('10', 18),
    ];

    this.config = {
      minEdgeBpsScreen: 5,
      minEdgeBpsConfirm: 10,
      bufferBps: 10,
      sizesWei: defaultSizes,
      debugGroups: false,
      fullPairs: false,
      topNQuoterConfirms: 5,
      ...config
    } as typeof this.config;

    this.state = {
      ticksProcessed: 0,
      groupsEvaluated: 0,
      pairsEvaluated: 0,
      candidatesScreened: 0,
      candidatesConfirmed: 0,
      txsSubmitted: 0,
      errorsCount: 0,
      quoterAttempts: 0,
      quoterSuccess: 0,
      quoterFail: 0,
    };

    this.poolRefs = new Map();
    this.initializePools(pools);
  }

  private initializePools(pools: WhypePoolInput[]): void {
    const whypeLower = this.config.whype.toLowerCase();
    
    for (const poolInput of pools) {
      const token0Lower = poolInput.token0.toLowerCase();
      const token1Lower = poolInput.token1.toLowerCase();
      
      // Only include pools that contain WHYPE
      if (token0Lower !== whypeLower && token1Lower !== whypeLower) {
        continue;
      }

      const poolRef: PoolRef = {
        address: poolInput.address,
        family: poolInput.family,
        token0: poolInput.token0,
        token1: poolInput.token1,
        fee: poolInput.feeTier,
        feePpm: poolInput.feePpm,
        router: poolInput.router as Address | undefined,
        routerType: poolInput.routerType as RouterType | undefined,
        profileKey: poolInput.profileKey,
        algebraDeployer: poolInput.deployer,
        executionDisabled: false,
      };

      this.poolRefs.set(poolInput.address.toLowerCase() as Address, poolRef);
    }

    this.config.log?.({ poolsLoaded: this.poolRefs.size }, 'WhypeDetector initialized');
  }

  async onBlockTick(tick: BlockTick): Promise<void> {
    if (tick.isReorg || tick.isDuplicate) {
      return;
    }

    if (this.busy) {
      this.config.log?.({ block: tick.blockNumber.toString() }, 'Skipping tick (busy)');
      return;
    }

    this.busy = true;
    this.state.ticksProcessed++;

    try {
      const snapshots = this.getPoolSnapshots();
      const screenResult = this.screenCandidates(snapshots, tick.blockNumber);
      
      // Enhanced logging with all metrics
      const logObj: any = {
        block: tick.blockNumber.toString(),
        groupsEvaluated: screenResult.groupsEvaluated,
        pairsConsidered: screenResult.pairsConsidered,
        pairsEvaluated: screenResult.pairsEvaluated,
        pairsProfitable: screenResult.pairsProfitable,
        pairsAboveThreshold: screenResult.pairsAboveThreshold,
        bestSignedEdgeBps: screenResult.bestSignedEdgeBps !== null ? Number(screenResult.bestSignedEdgeBps) : null,
        bestSignedEdgeBpsMin: screenResult.bestSignedEdgeBpsMin !== null ? Number(screenResult.bestSignedEdgeBpsMin) : null,
        bestPositiveEdgeBps: screenResult.bestPositiveEdgeBps !== null ? Number(screenResult.bestPositiveEdgeBps) : null,
        bestAbsEdgeBps: screenResult.bestAbsEdgeBps !== null ? Number(screenResult.bestAbsEdgeBps) : null,
        poolsTracked: this.poolRefs.size,
        snapshotsAvailable: snapshots.size,
        candidatesScreened: screenResult.candidates.length,
        quoterAttempts: this.state.quoterAttempts || 0,
        quoterSuccess: this.state.quoterSuccess || 0,
        quoterFail: this.state.quoterFail || 0,
      };

      if (screenResult.diagnostic) {
        logObj.poolsWithSnapshots = screenResult.diagnostic.poolsWithSnapshots;
        logObj.groupsWithAnyPairs = screenResult.diagnostic.groupsWithAnyPairs;
        logObj.groupsWithProfitablePairs = screenResult.diagnostic.groupsWithProfitablePairs;
        logObj.groupsAboveThreshold = screenResult.diagnostic.groupsAboveThreshold;
        if (screenResult.diagnostic.groupDetails) {
          logObj.groupDetails = screenResult.diagnostic.groupDetails;
        }
      }
      
      // Determine reason
      if (screenResult.pairsConsidered === 0) {
        logObj.reason = 'noValidPairs';
      } else if (screenResult.bestPositiveEdgeBps !== null) {
        const bestPositiveNum = Number(screenResult.bestPositiveEdgeBps);
        if (bestPositiveNum < this.config.minEdgeBpsScreen) {
          logObj.reason = `belowThreshold (bestPositive=${bestPositiveNum} bps, need ${this.config.minEdgeBpsScreen} bps)`;
        } else {
          logObj.reason = 'candidatesFound';
        }
      } else {
        logObj.reason = 'belowThreshold';
        logObj.note = `bestPositiveEdgeBps=null (all ${screenResult.pairsConsidered} pairs have negative profit)`;
      }

      // Select top N candidates for quoter confirmation
      const topCandidates = screenResult.candidates.slice(0, this.config.topNQuoterConfirms);
      
      if (topCandidates.length === 0) {
        this.config.log?.(logObj, '[TICK]');
        return;
      }

      // Confirm top N candidates with quoter
      let confirmedCandidate: ConfirmedCandidate | null = null;
      
      for (const candidate of topCandidates) {
        this.state.quoterAttempts = (this.state.quoterAttempts || 0) + 1;
        const confirmed = await this.confirmCandidate(candidate, tick.blockNumber);
        
        if (confirmed) {
          this.state.quoterSuccess = (this.state.quoterSuccess || 0) + 1;
          confirmedCandidate = confirmed;
          break; // Use first confirmed candidate
        } else {
          this.state.quoterFail = (this.state.quoterFail || 0) + 1;
        }
      }
      
      if (!confirmedCandidate) {
        logObj.quoterFailReason = 'allTopNCandidatesFailedQuoterConfirmation';
        this.config.log?.(logObj, '[TICK]');
        return;
      }

      this.state.candidatesConfirmed++;

      // Log confirmed opportunity
      this.config.log?.({
        block: tick.blockNumber.toString(),
        poolA: confirmedCandidate.candidate.poolA.address,
        poolB: confirmedCandidate.candidate.poolB.address,
        tokenMid: confirmedCandidate.candidate.tokenMid,
        direction: confirmedCandidate.candidate.direction || 'AB',
        amountIn: confirmedCandidate.candidate.amountIn.toString(),
        quote1Out: confirmedCandidate.quote1Out.toString(),
        quote2Out: confirmedCandidate.quote2Out.toString(),
        profitConfirm: confirmedCandidate.profitConfirm.toString(),
        edgeConfirmBps: Number(confirmedCandidate.edgeConfirmBps),
        minOut1: confirmedCandidate.minOut1.toString(),
        minOut2: confirmedCandidate.minOut2.toString(),
        bufferBps: this.config.bufferBps,
      }, '[OPPORTUNITY]');

      // Execute if not dry-run
      if (this.walletClient) {
        await this.executeCandidate(confirmedCandidate, tick.blockNumber);
        this.state.txsSubmitted++;
      } else {
        this.config.log?.({
          profitConfirm: confirmedCandidate.profitConfirm.toString(),
          edgeConfirmBps: Number(confirmedCandidate.edgeConfirmBps),
          minOut1: confirmedCandidate.minOut1.toString(),
          minOut2: confirmedCandidate.minOut2.toString(),
          bufferBps: this.config.bufferBps,
        }, '[EXECUTE] skipped (dry-run)');
      }

    } catch (e) {
      this.state.errorsCount++;
      this.config.log?.({ error: (e as Error).message, block: tick.blockNumber.toString() }, 'Tick error');
    } finally {
      this.busy = false;
    }
  }

  private getPoolSnapshots(): Map<Address, PoolSnapshot> {
    const snapshots = new Map<Address, PoolSnapshot>();
    const allStates = this.poolStateStore.getAll();

    for (const state of allStates) {
      const poolLower = state.pool.toLowerCase() as Address;
      const poolRef = this.poolRefs.get(poolLower);
      if (!poolRef) continue;

      if (state.kind === 'v3' || state.kind === 'algebra') {
        if (state.sqrtPriceX96) {
          // Determine feeModel
          let feeModel: 'univ3_feeTier' | 'algebra_dynamic' | 'unknown' = 'unknown';
          if (state.kind === 'algebra') {
            feeModel = state.feePpm !== undefined ? 'algebra_dynamic' : 'unknown';
          } else if (state.kind === 'v3') {
            feeModel = state.feePpm !== undefined ? 'univ3_feeTier' : 'unknown';
          }

          snapshots.set(poolLower, {
            pool: state.pool,
            kind: state.kind,
            blockNumber: state.blockNumber,
            sqrtPriceX96: state.sqrtPriceX96,
            feePpm: state.feePpm,
            feeModel,
          });
        }
      } else if (state.kind === 'v2') {
        if (state.reserve0 && state.reserve1) {
          snapshots.set(poolLower, {
            pool: state.pool,
            kind: 'v2',
            blockNumber: state.blockNumber,
            reserve0: state.reserve0,
            reserve1: state.reserve1,
            feeModel: 'unknown', // V2 pools don't have deterministic fees for screening
          });
        }
      }
    }

    return snapshots;
  }

  private screenCandidates(
    snapshots: Map<Address, PoolSnapshot>,
    blockNumber: bigint
  ): {
    candidates: BestCandidate[]; // All candidates sorted by signedEdgeBps (best first)
    groupsEvaluated: number;
    pairsConsidered: number; // All poolA/poolB/size combinations actually computed (even if negative profit)
    pairsEvaluated: number; // Pairs that computed spot math successfully (same as pairsConsidered for now)
    pairsProfitable: number; // Pairs with profit > 0
    pairsAboveThreshold: number; // Pairs with edgeBpsSigned >= minEdgeBpsScreen
    bestSignedEdgeBps: bigint | null;
    bestSignedEdgeBpsMin: bigint | null; // Most negative (worst)
    bestPositiveEdgeBps: bigint | null;
    bestAbsEdgeBps: bigint | null;
    diagnostic?: {
      poolsWithSnapshots: number;
      groupsWithAnyPairs: number; // Groups with at least 1 pair considered
      groupsWithProfitablePairs: number;
      groupsAboveThreshold: number;
      groupDetails?: Array<{
        tokenMid: string;
        poolsInGroup: number;
        poolsWithSnapshots: number;
        poolsWithExecutionInfo: number;
        poolsWithDeterministicFee: number;
        poolsRequiringQuoterFee: number;
        pairsConsidered: number;
        bestSignedEdgeBps: number | null;
        bestSignedEdgeBpsMin: number | null;
        bestPositiveEdgeBps: number | null;
        bestAbsEdgeBps: number | null;
        skipReason?: string;
      }>;
    };
  } {
    // Group pools by tokenMid
    const whypeLower = this.config.whype.toLowerCase();
    const groupsByTokenMid = new Map<Address, PoolRef[]>();

    for (const poolRef of this.poolRefs.values()) {
      const token0Lower = poolRef.token0.toLowerCase();
      const token1Lower = poolRef.token1.toLowerCase();
      
      let tokenMid: Address;
      if (token0Lower === whypeLower) {
        tokenMid = poolRef.token1;
      } else if (token1Lower === whypeLower) {
        tokenMid = poolRef.token0;
      } else {
        continue; // Should not happen after filtering
      }

      const tokenMidLower = tokenMid.toLowerCase() as Address;
      if (!groupsByTokenMid.has(tokenMidLower)) {
        groupsByTokenMid.set(tokenMidLower, []);
      }
      groupsByTokenMid.get(tokenMidLower)!.push(poolRef);
    }

    // Filter groups with < 2 pools
    const validGroups = Array.from(groupsByTokenMid.entries()).filter(([_, pools]) => pools.length >= 2);
    
    const allCandidates: BestCandidate[] = [];
    let bestSignedEdgeBps: bigint | null = null;
    let bestSignedEdgeBpsMin: bigint | null = null;
    let bestPositiveEdgeBps: bigint | null = null;
    let bestAbsEdgeBps: bigint | null = null;

    // Diagnostic counters
    let poolsWithSnapshots = 0;
    let pairsConsidered = 0; // All computed pairs
    let pairsEvaluated = 0; // Successfully computed (same as pairsConsidered for now)
    let pairsProfitable = 0; // profit > 0
    let pairsAboveThreshold = 0; // edgeBpsSigned >= threshold
    let groupsWithAnyPairs = 0;
    let groupsWithProfitablePairs = 0;
    let groupsAboveThreshold = 0;
    const groupDetails: Array<{
      tokenMid: string;
      poolsInGroup: number;
      poolsWithSnapshots: number;
      poolsWithExecutionInfo: number;
      poolsWithDeterministicFee: number;
      poolsRequiringQuoterFee: number;
      pairsConsidered: number;
      bestSignedEdgeBps: number | null;
      bestSignedEdgeBpsMin: number | null;
      bestPositiveEdgeBps: number | null;
      bestAbsEdgeBps: number | null;
      skipReason?: string;
    }> = [];

    // Helper to check if pool has valid snapshot and fee info
    const hasValidSnapshotAndFee = (pool: PoolRef, snap: PoolSnapshot | undefined): boolean => {
      if (!snap || (snap.kind !== 'v3' && snap.kind !== 'algebra')) return false;
      // Require deterministic fee info
      if (snap.feePpm === undefined || snap.feeModel === 'unknown') return false;
      return true;
    };
    
    // Helper to count pools with snapshots (for diagnostics)
    const countPoolsWithSnapshots = (pools: PoolRef[]): number => {
      return pools.filter(p => {
        const snap = snapshots.get(p.address.toLowerCase() as Address);
        return snap && (snap.kind === 'v3' || snap.kind === 'algebra');
      }).length;
    };
    
    // Helper to count pools with deterministic fees (for diagnostics)
    const countPoolsWithDeterministicFee = (pools: PoolRef[]): number => {
      return pools.filter(p => {
        const snap = snapshots.get(p.address.toLowerCase() as Address);
        return hasValidSnapshotAndFee(p, snap);
      }).length;
    };
    
    // Helper to count pools with execution info (for diagnostics)
    const countPoolsWithExecutionInfo = (pools: PoolRef[]): number => {
      return pools.filter(p => {
        const validation = validatePoolExecutionInfo(p, this.config.log);
        return validation.valid;
      }).length;
    };
    
    // Helper to count pools requiring quoter for fee (for diagnostics)
    const countPoolsRequiringQuoterFee = (pools: PoolRef[]): number => {
      return pools.filter(p => {
        const snap = snapshots.get(p.address.toLowerCase() as Address);
        // Pools with unknown fee model or missing feePpm require quoter
        return snap && (snap.kind === 'v3' || snap.kind === 'algebra') && 
               (snap.feeModel === 'unknown' || snap.feePpm === undefined);
      }).length;
    };

    // Helper functions for directional leg evaluation
    const simulateLegOut = (
      poolRef: PoolRef,
      poolSnap: PoolSnapshot,
      tokenIn: Address,
      tokenOut: Address,
      amountIn: bigint
    ): { outRaw: bigint; outNet: bigint; ok: boolean; reason?: string; feeModel?: string; feePpmUsed?: number } => {
      const result = this.screenOut(poolRef, poolSnap, tokenIn, tokenOut, amountIn);
      return {
        outRaw: result.outRaw,
        outNet: result.outRaw, // outRaw already has fee applied
        ok: result.ok,
        reason: result.errMsg,
        feeModel: poolSnap.feeModel,
        feePpmUsed: result.feePpmUsed,
      };
    };

    const simulateCycle = (
      poolBuy: PoolRef,
      poolSell: PoolRef,
      tokenMid: Address,
      amountIn: bigint
    ): {
      poolA: PoolRef;
      poolB: PoolRef;
      tokenMid: Address;
      amountIn: bigint;
      outMid: bigint;
      outWhype: bigint;
      profit: bigint;
      edgeBpsSigned: bigint;
      ok: boolean;
      feeModelA?: string;
      feePpmUsedA?: number;
      feeModelB?: string;
      feePpmUsedB?: number;
    } | null => {
      const snapBuy = snapshots.get(poolBuy.address.toLowerCase() as Address);
      const snapSell = snapshots.get(poolSell.address.toLowerCase() as Address);
      if (!snapBuy || !snapSell) return null;

      // Leg 1: WHYPE -> tokenMid on poolBuy
      const leg1 = simulateLegOut(poolBuy, snapBuy, this.config.whype, tokenMid, amountIn);
      if (!leg1.ok || leg1.outRaw === 0n) return null;
      const outMid = leg1.outRaw;

      // Leg 2: tokenMid -> WHYPE on poolSell
      const leg2 = simulateLegOut(poolSell, snapSell, tokenMid, this.config.whype, outMid);
      if (!leg2.ok || leg2.outRaw === 0n) return null;
      const outWhype = leg2.outRaw;

      const profit = outWhype - amountIn;
      const edgeBpsSigned = (profit * 10000n) / amountIn;

      return {
        poolA: poolBuy,
        poolB: poolSell,
        tokenMid,
        amountIn,
        outMid,
        outWhype,
        profit,
        edgeBpsSigned,
        ok: true,
        feeModelA: leg1.feeModel,
        feePpmUsedA: leg1.feePpmUsed,
        feeModelB: leg2.feeModel,
        feePpmUsedB: leg2.feePpmUsed,
      };
    };

    for (const [tokenMid, pools] of validGroups) {
      const poolsWithSnapshotsInGroup = countPoolsWithSnapshots(pools);
      const poolsWithDeterministicFeeInGroup = countPoolsWithDeterministicFee(pools);
      poolsWithSnapshots += poolsWithSnapshotsInGroup;

      // Filter pools with valid snapshots and fee info
      const eligiblePools = pools.filter(p => {
        const snap = snapshots.get(p.address.toLowerCase() as Address);
        return hasValidSnapshotAndFee(p, snap);
      });

      // Group-level counters
      let groupPairsConsidered = 0;
      let groupPairsProfitable = 0;
      let groupPairsAboveThreshold = 0;
      let groupBestSignedEdgeBps: bigint | null = null;
      let groupBestPositiveEdgeBps: bigint | null = null;
      let groupBestAbsEdgeBps: bigint | null = null;
      
      let groupSkipReason: string | undefined;
      
      // Check if group is eligible
      if (eligiblePools.length < 2) {
        if (poolsWithSnapshotsInGroup === 0) {
          groupSkipReason = 'missingSnapshots';
        } else if (poolsWithDeterministicFeeInGroup === 0) {
          groupSkipReason = 'feeUnknown';
        } else if (poolsWithDeterministicFeeInGroup === 1) {
          groupSkipReason = 'notEnoughPools';
        } else {
          groupSkipReason = 'notEnoughPools';
        }
        const poolsWithExecutionInfoInGroup = countPoolsWithExecutionInfo(pools);
        const poolsRequiringQuoterFeeInGroup = countPoolsRequiringQuoterFee(pools);
        
        if (this.config.debugGroups) {
          groupDetails.push({
            tokenMid: tokenMid.slice(0, 10),
            poolsInGroup: pools.length,
            poolsWithSnapshots: poolsWithSnapshotsInGroup,
            poolsWithExecutionInfo: poolsWithExecutionInfoInGroup,
            poolsWithDeterministicFee: poolsWithDeterministicFeeInGroup,
            poolsRequiringQuoterFee: poolsRequiringQuoterFeeInGroup,
            pairsConsidered: 0,
            bestSignedEdgeBps: null,
            bestSignedEdgeBpsMin: null,
            bestPositiveEdgeBps: null,
            bestAbsEdgeBps: null,
            skipReason: groupSkipReason,
          });
        }
        continue;
      }

      // Evaluate pool combinations across all sizes
      let groupBestSignedEdgeBpsMin: bigint | null = null;
      let hasLoggedFirstPair = false;

      // Helper to process a cycle result and update metrics
      const processCycleResult = (cycle: ReturnType<typeof simulateCycle>, direction: 'AB' | 'BA') => {
        if (!cycle || !cycle.ok) return;

        const edgeBpsAbs = cycle.edgeBpsSigned < 0n ? -cycle.edgeBpsSigned : cycle.edgeBpsSigned;

        // Track group-level metrics
        if (groupBestSignedEdgeBps === null || cycle.edgeBpsSigned > groupBestSignedEdgeBps) {
          groupBestSignedEdgeBps = cycle.edgeBpsSigned;
        }
        if (groupBestSignedEdgeBpsMin === null || cycle.edgeBpsSigned < groupBestSignedEdgeBpsMin) {
          groupBestSignedEdgeBpsMin = cycle.edgeBpsSigned;
        }
        if (groupBestAbsEdgeBps === null || edgeBpsAbs > groupBestAbsEdgeBps) {
          groupBestAbsEdgeBps = edgeBpsAbs;
        }

        // Track global metrics
        if (bestSignedEdgeBps === null || cycle.edgeBpsSigned > bestSignedEdgeBps) {
          bestSignedEdgeBps = cycle.edgeBpsSigned;
        }
        if (bestSignedEdgeBpsMin === null || cycle.edgeBpsSigned < bestSignedEdgeBpsMin) {
          bestSignedEdgeBpsMin = cycle.edgeBpsSigned;
        }
        if (bestAbsEdgeBps === null || edgeBpsAbs > bestAbsEdgeBps) {
          bestAbsEdgeBps = edgeBpsAbs;
        }

        if (cycle.profit > 0n) {
          pairsProfitable++;
          groupPairsProfitable++;
          if (bestPositiveEdgeBps === null || cycle.edgeBpsSigned > bestPositiveEdgeBps) {
            bestPositiveEdgeBps = cycle.edgeBpsSigned;
          }
          if (groupBestPositiveEdgeBps === null || cycle.edgeBpsSigned > groupBestPositiveEdgeBps) {
            groupBestPositiveEdgeBps = cycle.edgeBpsSigned;
          }
        }

        if (cycle.edgeBpsSigned >= BigInt(this.config.minEdgeBpsScreen) && cycle.profit > 0n) {
          pairsAboveThreshold++;
          groupPairsAboveThreshold++;
        }

        // Debug: Log first pair with details (only once per tick)
        if (!hasLoggedFirstPair) {
          hasLoggedFirstPair = true;
          const snapA = snapshots.get(cycle.poolA.address.toLowerCase() as Address)!;
          const snapB = snapshots.get(cycle.poolB.address.toLowerCase() as Address)!;
          this.config.log?.({
            debug: 'firstPair',
            tokenMid,
            amountIn: cycle.amountIn.toString(),
            outMid: cycle.outMid.toString(),
            outWhype: cycle.outWhype.toString(),
            profit: cycle.profit.toString(),
            edgeBpsSigned: Number(cycle.edgeBpsSigned),
            poolA: cycle.poolA.address,
            poolB: cycle.poolB.address,
            direction,
            feeModelA: cycle.feeModelA,
            feePpmA: snapA.feePpm,
            feeModelB: cycle.feeModelB,
            feePpmB: snapB.feePpm,
            feePpmUsedA: cycle.feePpmUsedA,
            feePpmUsedB: cycle.feePpmUsedB,
          }, '[DEBUG_FIRST_PAIR]');
        }

        // Collect ALL candidates
        const snapA = snapshots.get(cycle.poolA.address.toLowerCase() as Address)!;
        const snapB = snapshots.get(cycle.poolB.address.toLowerCase() as Address)!;
        allCandidates.push({
          poolA: cycle.poolA,
          poolB: cycle.poolB,
          tokenMid: cycle.tokenMid,
          amountIn: cycle.amountIn,
          outMidScreen: cycle.outMid,
          outWhypeScreen: cycle.outWhype,
          profitScreen: cycle.profit,
          edgeScreenBps: cycle.edgeBpsSigned,
          snapBlockA: snapA.blockNumber,
          snapBlockB: snapB.blockNumber,
          sqrtPA: snapA.sqrtPriceX96,
          sqrtPB: snapB.sqrtPriceX96,
          direction,
        });
      };

      for (const sizeWei of this.config.sizesWei) {
        if (this.config.fullPairs) {
          // Brute force mode: evaluate all pool pairs with direction symmetry
          for (const poolA of eligiblePools) {
            for (const poolB of eligiblePools) {
              if (poolA.address.toLowerCase() === poolB.address.toLowerCase()) continue;

              // Evaluate AB direction
              pairsConsidered++;
              const cycleAB = simulateCycle(poolA, poolB, tokenMid, sizeWei);
              if (cycleAB && cycleAB.ok) {
                pairsEvaluated++;
                groupPairsConsidered++;
                processCycleResult(cycleAB, 'AB');
              }

              // Evaluate BA direction
              pairsConsidered++;
              const cycleBA = simulateCycle(poolB, poolA, tokenMid, sizeWei);
              if (cycleBA && cycleBA.ok) {
                pairsEvaluated++;
                groupPairsConsidered++;
                processCycleResult(cycleBA, 'BA');
              }
            }
          }
        } else {
          // Best-per-leg mode: find best pool for each leg
          // Step 1: Find best pool for leg1 (WHYPE -> tokenMid)
          let bestPoolBuy: PoolRef | null = null;
          let bestOutMid: bigint = 0n;
          for (const pool of eligiblePools) {
            const snap = snapshots.get(pool.address.toLowerCase() as Address)!;
            const leg1Result = simulateLegOut(pool, snap, this.config.whype, tokenMid, sizeWei);
            if (leg1Result.ok && leg1Result.outRaw > bestOutMid) {
              bestOutMid = leg1Result.outRaw;
              bestPoolBuy = pool;
            }
          }

          if (!bestPoolBuy || bestOutMid === 0n) continue;

          // Step 2: Find best pool for leg2 (tokenMid -> WHYPE) using bestOutMid from step 1
          let bestPoolSell: PoolRef | null = null;
          let bestOutWhype: bigint = 0n;
          for (const pool of eligiblePools) {
            const snap = snapshots.get(pool.address.toLowerCase() as Address)!;
            const leg2Result = simulateLegOut(pool, snap, tokenMid, this.config.whype, bestOutMid);
            if (leg2Result.ok && leg2Result.outRaw > bestOutWhype) {
              bestOutWhype = leg2Result.outRaw;
              bestPoolSell = pool;
            }
          }

          if (!bestPoolSell) continue;

          // Step 3: Evaluate the best combination (AB direction)
          pairsConsidered++;
          const cycleAB = simulateCycle(bestPoolBuy, bestPoolSell, tokenMid, sizeWei);
          if (cycleAB && cycleAB.ok) {
            pairsEvaluated++;
            groupPairsConsidered++;
            processCycleResult(cycleAB, 'AB');
          }

          // Step 4: Also evaluate reversed direction if pools differ
          if (bestPoolBuy.address.toLowerCase() !== bestPoolSell.address.toLowerCase()) {
            pairsConsidered++;
            const cycleBA = simulateCycle(bestPoolSell, bestPoolBuy, tokenMid, sizeWei);
            if (cycleBA && cycleBA.ok) {
              pairsEvaluated++;
              groupPairsConsidered++;
              processCycleResult(cycleBA, 'BA');
            }
          }
        }
      }

      // Update group-level counters
      if (groupPairsConsidered > 0) {
        groupsWithAnyPairs++;
        if (groupPairsProfitable > 0) {
          groupsWithProfitablePairs++;
        }
        if (groupPairsAboveThreshold > 0) {
          groupsAboveThreshold++;
        }
      }
      
      const poolsWithExecutionInfoInGroup = countPoolsWithExecutionInfo(pools);
      const poolsRequiringQuoterFeeInGroup = countPoolsRequiringQuoterFee(pools);
      
      // Add group details for DEBUG_GROUPS
      if (this.config.debugGroups) {
        groupDetails.push({
          tokenMid: tokenMid.slice(0, 10),
          poolsInGroup: pools.length,
          poolsWithSnapshots: poolsWithSnapshotsInGroup,
          poolsWithExecutionInfo: poolsWithExecutionInfoInGroup,
          poolsWithDeterministicFee: poolsWithDeterministicFeeInGroup,
          poolsRequiringQuoterFee: poolsRequiringQuoterFeeInGroup,
          pairsConsidered: groupPairsConsidered,
          bestSignedEdgeBps: groupBestSignedEdgeBps !== null ? Number(groupBestSignedEdgeBps) : null,
          bestSignedEdgeBpsMin: groupBestSignedEdgeBpsMin !== null ? Number(groupBestSignedEdgeBpsMin) : null,
          bestPositiveEdgeBps: groupBestPositiveEdgeBps !== null ? Number(groupBestPositiveEdgeBps) : null,
          bestAbsEdgeBps: groupBestAbsEdgeBps !== null ? Number(groupBestAbsEdgeBps) : null,
          skipReason: groupSkipReason,
        });
      }
    }

    this.state.groupsEvaluated = validGroups.length;
    this.state.pairsEvaluated = pairsEvaluated;
    this.state.candidatesScreened += allCandidates.length;

    // Sort candidates by signedEdgeBps (best first - highest, even if negative)
    allCandidates.sort((a, b) => {
      if (a.edgeScreenBps > b.edgeScreenBps) return -1;
      if (a.edgeScreenBps < b.edgeScreenBps) return 1;
      return 0;
    });

    return {
      candidates: allCandidates,
      groupsEvaluated: validGroups.length,
      pairsConsidered,
      pairsEvaluated,
      pairsProfitable,
      pairsAboveThreshold,
      bestSignedEdgeBps,
      bestSignedEdgeBpsMin,
      bestPositiveEdgeBps,
      bestAbsEdgeBps,
      diagnostic: {
        poolsWithSnapshots,
        groupsWithAnyPairs,
        groupsWithProfitablePairs,
        groupsAboveThreshold,
        groupDetails: this.config.debugGroups ? groupDetails : undefined,
      },
    };
  }

  private screenOut(
    poolRef: PoolRef,
    snapshot: PoolSnapshot,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint
  ): ScreenResult {
    if (amountIn === 0n) {
      return { outRaw: 0n, ok: false, errCode: 'ERR_ZERO_AMOUNT_IN', errMsg: 'amountIn is zero' };
    }

    if (snapshot.kind !== 'v3' && snapshot.kind !== 'algebra') {
      return { outRaw: 0n, ok: false, errCode: 'ERR_UNSUPPORTED_FAMILY', errMsg: `Family: ${snapshot.kind}` };
    }

    if (!snapshot.sqrtPriceX96 || snapshot.sqrtPriceX96 === 0n) {
      return { outRaw: 0n, ok: false, errCode: 'ERR_NO_SQRT_PRICE', errMsg: 'sqrtPriceX96 missing or zero' };
    }

    // Determine feePpm - prefer snapshot feePpm (from on-chain state) over poolRef metadata
    let feePpm: number;
    if (snapshot.feePpm !== undefined) {
      // Use feePpm from snapshot (read from on-chain state during warmup/refresh)
      feePpm = snapshot.feePpm;
    } else if (poolRef.feePpm !== undefined) {
      feePpm = poolRef.feePpm;
    } else if (poolRef.family === 'univ3' && poolRef.fee !== undefined) {
      // UniV3 fee tier: 500 = 0.05% = 500 ppm, 3000 = 0.3% = 3000 ppm, 10000 = 1% = 10000 ppm
      // Fee tier value IS the ppm value (500 = 500 ppm, not 50000 ppm)
      feePpm = poolRef.fee;
    } else if (poolRef.family === 'algebra') {
      feePpm = ALGEBRA_FEE_FALLBACK_PPM;
    } else {
      feePpm = 0;
    }

    // Apply fee: amountInNet = amountIn * (1_000_000 - feePpm) / 1_000_000
    const amountInNet = feePpm > 0
      ? (amountIn * BigInt(1_000_000 - feePpm)) / 1_000_000n
      : amountIn;

    // Determine direction
    const tokenInLower = tokenIn.toLowerCase();
    const token0Lower = poolRef.token0.toLowerCase();
    const zeroForOne = tokenInLower === token0Lower;

    // Compute spot quote
    const Q96 = 1n << 96n;
    const Q192 = 1n << 192n;
    const sqrtP = snapshot.sqrtPriceX96;
    const sqrtP2 = sqrtP * sqrtP;

    let outRaw: bigint;
    if (zeroForOne) {
      outRaw = (amountInNet * sqrtP2) / Q192;
    } else {
      if (sqrtP2 === 0n) {
        return { outRaw: 0n, ok: false, errCode: 'ERR_DIV0_PRICE', errMsg: 'sqrtP^2 is zero' };
      }
      outRaw = (amountInNet * Q192) / sqrtP2;
    }

    if (outRaw === 0n) {
      return { outRaw: 0n, ok: false, errCode: 'ERR_ZERO_OUTPUT', errMsg: 'Output is zero' };
    }

    return { outRaw, feePpmUsed: feePpm, ok: true };
  }

  private async confirmCandidate(
    candidate: BestCandidate,
    blockNumber: bigint
  ): Promise<ConfirmedCandidate | null> {
    try {
      // Skip if execution disabled
      if (candidate.poolA.executionDisabled || candidate.poolB.executionDisabled) {
        return null;
      }

      // Quote leg 1: WHYPE -> tokenMid
      let quote1Out: bigint;
      try {
        quote1Out = await quoteSwap(
          this.publicClient,
          candidate.poolA,
          this.config.whype,
          candidate.tokenMid,
          candidate.amountIn
        );
      } catch (e: any) {
        if (!candidate.poolA.router || !candidate.poolA.routerType) {
          candidate.poolA.executionDisabled = true;
          this.config.log?.({ pool: candidate.poolA.address, error: e.message?.slice(0, 60) }, '[WHYPE] pool execution disabled');
        }
        throw e;
      }

      // Quote leg 2: tokenMid -> WHYPE
      let quote2Out: bigint;
      try {
        quote2Out = await quoteSwap(
          this.publicClient,
          candidate.poolB,
          candidate.tokenMid,
          this.config.whype,
          quote1Out
        );
      } catch (e: any) {
        if (!candidate.poolB.router || !candidate.poolB.routerType) {
          candidate.poolB.executionDisabled = true;
          this.config.log?.({ pool: candidate.poolB.address, error: e.message?.slice(0, 60) }, '[WHYPE] pool execution disabled');
        }
        throw e;
      }

      // Compute profit and edge
      const profitConfirm = quote2Out > candidate.amountIn ? quote2Out - candidate.amountIn : 0n;
      const edgeConfirmBps = (profitConfirm * 10000n) / candidate.amountIn;

      // Check thresholds
      if (edgeConfirmBps < BigInt(this.config.minEdgeBpsConfirm) || profitConfirm <= 0n) {
        return null;
      }

      // Compute minima with buffer
      const minOut1 = (quote1Out * BigInt(10000 - this.config.bufferBps)) / 10000n;
      const minOut2 = (quote2Out * BigInt(10000 - this.config.bufferBps)) / 10000n;

      this.config.log?.({
        poolA: candidate.poolA.address,
        poolB: candidate.poolB.address,
        tokenMid: candidate.tokenMid,
        quote1Out: quote1Out.toString(),
        quote2Out: quote2Out.toString(),
        profitConfirm: profitConfirm.toString(),
        edgeConfirmBps: Number(edgeConfirmBps),
        minOut1: minOut1.toString(),
        minOut2: minOut2.toString(),
        bufferBps: this.config.bufferBps,
      }, '[CONFIRM]');

      return {
        candidate,
        quote1Out,
        quote2Out,
        profitConfirm,
        edgeConfirmBps,
        minOut1,
        minOut2,
      };
    } catch (e) {
      this.config.log?.({ error: (e as Error).message }, '[CONFIRM] failed');
      return null;
    }
  }

  private async executeCandidate(confirmed: ConfirmedCandidate, blockNumber: bigint): Promise<void> {
    if (!this.walletClient) {
      return;
    }

    const { candidate } = confirmed;

    // Resolve router info
    const execInfo1 = resolvePoolExecutionInfo(candidate.poolA);
    const execInfo2 = resolvePoolExecutionInfo(candidate.poolB);
    if (!execInfo1 || !execInfo2) {
      throw new Error(`Cannot resolve router info for execution`);
    }

    // Encode swap 1
    const swapData1 = this.encodeSwap(
      candidate.poolA,
      this.config.whype,
      candidate.tokenMid,
      candidate.amountIn,
      confirmed.minOut1,
      this.arbContract
    );

    // Encode swap 2
    const swapData2 = this.encodeSwap(
      candidate.poolB,
      candidate.tokenMid,
      this.config.whype,
      confirmed.quote1Out,
      confirmed.minOut2,
      this.arbContract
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

    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    const minProfit = confirmed.profitConfirm; // Use confirmed profit as minimum

    const calldata = encodeFunctionData({
      abi: arbAbi,
      functionName: 'executeArbitrageWithTransfer',
      args: [
        this.config.whype, // inputToken
        candidate.amountIn, // inputAmount
        this.config.whype, // profitToken
        minProfit, // minProfit
        false, // allowLoss
        deadline, // deadline
        execInfo1.router, // router1
        swapData1, // swapData1
        execInfo2.router, // router2
        swapData2 // swapData2
      ]
    });

    // Submit tx
    const account = this.walletClient.account;
    if (!account) {
      throw new Error('walletClient.account is required');
    }

    const hash = await this.walletClient.sendTransaction({
      account,
      chain: this.walletClient.chain,
      to: this.arbContract,
      data: calldata,
      value: 0n
    });

    this.config.log?.({
      txHash: hash,
      profitConfirm: confirmed.profitConfirm.toString(),
      edgeConfirmBps: Number(confirmed.edgeConfirmBps),
      block: blockNumber.toString(),
      bufferBps: this.config.bufferBps,
    }, '[EXECUTE] tx submitted');
  }

  private encodeSwap(
    poolRef: PoolRef,
    tokenIn: Address,
    tokenOut: Address,
    amountIn: bigint,
    amountOutMinimum: bigint,
    recipient: Address
  ): Hex {
    const execInfo = resolvePoolExecutionInfo(poolRef);
    if (!execInfo) {
      throw new Error(`Cannot resolve router for pool ${poolRef.address}`);
    }

    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);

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

  getState(): WhypeDetectorState {
    return { ...this.state };
  }
}
