/**
 * PoolStateStore - Event-driven pool state tracking with WS log subscriptions
 * 
 * Maintains hot state for a fixed set of pools via:
 * - Warmup: batched on-chain refresh
 * - WS logs: event-driven updates (Sync for V2, Swap for V3)
 * - Staleness: fallback refresh for stale pools
 */

import { createPublicClient, http, type PublicClient, decodeEventLog, parseAbiItem, keccak256, stringToHex, encodeFunctionData, decodeAbiParameters, type Address, type Hex } from 'viem';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Use same ABIs as existing modules (single source of truth)
const IUniswapV2Pair = JSON.parse(readFileSync(join(__dirname, '../abi/IUniswapV2Pair.json'), 'utf-8'));
const IUniswapV3Pool = JSON.parse(readFileSync(join(__dirname, '../abi/IUniswapV3Pool.json'), 'utf-8'));
const IHybraCLPool = JSON.parse(readFileSync(join(__dirname, '../abi/IHybraCLPool.json'), 'utf-8'));
const IAlgebraPool = JSON.parse(readFileSync(join(__dirname, '../abi/IAlgebraPool.json'), 'utf-8'));

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export type PoolId = Address;
export type PoolFamily = 'univ2' | 'univ3' | 'algebra' | 'unknown';
export type PoolStateKind = 'v2' | 'v3' | 'algebra' | 'unknown';

export interface PoolConfig {
  pool: Address;
  family: PoolFamily;
  token0?: Address;
  token1?: Address;
  fee?: number;
  tickSpacing?: number;
  algebraDeployer?: Address;
  variant?: 'standard' | 'hybra'; // For V3 pools: 'hybra' uses 6-field slot0, 'standard' uses 7-field
}

export interface PoolState {
  pool: Address;
  kind: PoolStateKind;
  blockNumber: bigint;
  updatedAtMs: number;
  
  // v2
  reserve0?: bigint;
  reserve1?: bigint;
  
  // v3 / algebra
  sqrtPriceX96?: bigint;
  tick?: number;
  liquidity?: bigint;
  
  // v3 / algebra: fee in parts per million
  feePpm?: number; // v3: from pool.fee() (uint24), algebra: from globalState (uint16, already in ppm)
  
  // diagnostics
  source: 'warmup_call' | 'ws_refresh' | 'block_refresh' | 'fallback_call';
}

export interface PoolStateStoreOptions {
  wsUrl: string;
  httpUrl: string;
  pools: PoolConfig[];
  staleAfterMs?: number; // Deprecated: kept for backward compat, not used in hybrid mode
  warmupTimeoutMs?: number;
  maxConcurrentCalls?: number;
  logAddresses?: Address[];
  logMode?: 'per_family' | 'all';
  log?: (obj: any, msg?: string) => void;
  smokeLogs?: boolean; // Enable smoke test for WS log subscriptions
  
  // BlockClock integration
  blockClock?: BlockClock; // Optional injected instance
  refreshMode?: 'block' | 'ws' | 'hybrid'; // default 'hybrid'
  refreshEveryBlocks?: number; // default 20
  refreshMaxPoolsPerTick?: number; // default 6 (all pools)
  refreshDebounceMs?: number; // default 150
  refreshConcurrency?: number; // default 3
  refreshCooldownMs?: number; // default 1000 per pool
  addressOnlyLogs?: boolean; // default true (subscribe with {address:[...]} and no topics)
}

export interface PoolStateStoreState {
  startedAtMs: number | null;
  poolsTracked: number;
  updatesCount: number;
  wsConnected: boolean;
  errorsCount: number;
  lastWarmupAtMs: number | null;
  stalePools: number; // Deprecated: kept for backward compat
  lastBlockTick?: { blockNumber: bigint; timestamp?: bigint };
  blockTicksCount: number;
  refreshRoundsCount: number;
  totals: {
    wsLogsTotal: number;
    wsDecodedUpdatesTotal: number;
    wsDecodeFailuresTotal: number;
    fallbackTotal: number;
    refreshExecutedTotal: number;
    errorsCount: number;
  };
}

export interface PoolMetrics {
  pool: Address;
  family: PoolFamily;
  kind?: PoolStateKind;
  wsLogsCount: number;
  wsDecodedUpdatesCount: number;
  wsDecodeFailuresCount: number;
  lastWsLogAtMs?: number; // Informational only
  lastWarmupAtMs?: number;
  refreshExecutedCount: number;
  lastRefreshAtMs?: number;
  lastRefreshBlock?: bigint;
  wsLogAgoMs?: number;
  refreshAgoMs?: number;
  isStale: boolean; // Based on lastRefreshAt, not lastWsLogAt
}

import { WsRpcClient } from './wsRpcClient.js';
import { BlockClock, type BlockTick } from './blockClock.js';

// ═══════════════════════════════════════════════════════════════════════════════
// EVENT SIGNATURES
// ═══════════════════════════════════════════════════════════════════════════════

const SYNC_EVENT = parseAbiItem('event Sync(uint112 reserve0, uint112 reserve1)');
const SWAP_V3_EVENT = parseAbiItem('event Swap(address indexed sender, address indexed recipient, int256 amount0, int256 amount1, uint160 sqrtPriceX96, uint128 liquidity, int24 tick)');

// Compute event topic hashes
const SYNC_TOPIC = keccak256(stringToHex('Sync(uint112,uint112)'));
const SWAP_V3_TOPIC = keccak256(stringToHex('Swap(address,address,int256,int256,uint160,uint128,int24)'));

// ═══════════════════════════════════════════════════════════════════════════════
// POOL STATE STORE
// ═══════════════════════════════════════════════════════════════════════════════

export class PoolStateStore {
  private opts: Required<Omit<PoolStateStoreOptions, 'logAddresses' | 'log' | 'blockClock'>> & Pick<PoolStateStoreOptions, 'logAddresses' | 'log' | 'blockClock'>;
  private state: PoolStateStoreState;
  private pools: Map<Address, PoolConfig>;
  private poolStates: Map<Address, PoolState>;
  private updateCallbacks: Set<(state: PoolState) => void> = new Set();
  
  private httpClient: PublicClient;
  private wsClient: WsRpcClient | null = null;
  private wsSubscriptions: string[] = [];
  private blockClock: BlockClock | null = null;
  private blockClockOwned = false; // Whether we created the BlockClock or it was injected
  private blockClockUnsubscribe: (() => void) | null = null;
  
  // Refresh state
  private refreshQueue = new Map<Address, { reason: string; blockNumber: bigint }>(); // Pool -> reason/block for WS-triggered refreshes
  private refreshDebounceTimers = new Map<Address, NodeJS.Timeout>(); // Per-pool debounce timers
  private refreshInProgress = false;
  private refreshRoundInProgress = false; // Block-based round in progress
  
  private errorLogTimestamps = new Map<Address, number>(); // Rate limit error logs per pool
  private wsLogsBroken = false; // Flag set if smoke test fails
  private subscriptionMessageCount = 0; // Debug counter for eth_subscription messages
  
  // Per-pool timestamps and metrics
  private lastWsLogAtMs = new Map<Address, number>(); // When WS log was last received (informational only)
  private lastRefreshAtMs = new Map<Address, number>(); // When pool was last refreshed (any source)
  private lastRefreshBlock = new Map<Address, bigint>(); // Block number of last refresh
  private lastRefreshCooldown = new Map<Address, number>(); // Cooldown timestamp per pool
  private lastEmittedKey = new Map<Address, string>(); // Last emitted meaningful key for dedupe
  
  // Warning tracking (warn once per pool + warning code)
  private warnedPools = new Set<string>(); // Key: `${pool.toLowerCase()}:${warningCode}`
  
  // Per-pool activity metrics
  private wsLogsCount = new Map<Address, number>(); // Total WS logs received (any log, before decode)
  private wsDecodedUpdatesCount = new Map<Address, number>(); // WS logs that decoded and produced state change + emit
  private wsDecodeFailuresCount = new Map<Address, number>(); // Decode failures (topic matched but decode failed)
  private refreshExecutedCount = new Map<Address, number>(); // Number of refreshes executed (any source)
  private lastWarmupAtMs = new Map<Address, number>(); // When warmup completed for this pool

  constructor(opts: PoolStateStoreOptions) {
    this.opts = {
      staleAfterMs: 3000,
      warmupTimeoutMs: 30000,
      maxConcurrentCalls: 4,
      logMode: 'per_family',
      smokeLogs: false,
      refreshMode: 'hybrid',
      refreshEveryBlocks: 20,
      refreshMaxPoolsPerTick: 6,
      refreshDebounceMs: 150,
      refreshConcurrency: 3,
      refreshCooldownMs: 1000,
      addressOnlyLogs: true,
      ...opts
    };

    // Use injected BlockClock or create our own
    if (opts.blockClock) {
      this.blockClock = opts.blockClock;
      this.blockClockOwned = false;
    }

    this.state = {
      startedAtMs: null,
      poolsTracked: opts.pools.length,
      updatesCount: 0,
      wsConnected: false,
      errorsCount: 0,
      lastWarmupAtMs: null,
      stalePools: 0,
      blockTicksCount: 0,
      refreshRoundsCount: 0,
      totals: {
        wsLogsTotal: 0,
        wsDecodedUpdatesTotal: 0,
        wsDecodeFailuresTotal: 0,
        fallbackTotal: 0,
        refreshExecutedTotal: 0,
        errorsCount: 0
      }
    };

    this.pools = new Map();
    this.poolStates = new Map();
    
    for (const pool of opts.pools) {
      this.pools.set(pool.pool.toLowerCase() as Address, pool);
    }

    this.httpClient = createPublicClient({
      transport: http(this.opts.httpUrl)
    });
  }

  onUpdate(callback: (state: PoolState) => void): () => void {
    this.updateCallbacks.add(callback);
    return () => {
      this.updateCallbacks.delete(callback);
    };
  }

  get(pool: Address): PoolState | undefined {
    return this.poolStates.get(pool.toLowerCase() as Address);
  }

  getAll(): PoolState[] {
    return Array.from(this.poolStates.values());
  }

  /**
   * Get all pool configs (for ArbDetector initialization)
   */
  getPoolConfigs(): PoolConfig[] {
    return Array.from(this.pools.values());
  }

  getState(): PoolStateStoreState {
    // Calculate totals
    let wsLogsTotal = 0;
    let wsDecodedUpdatesTotal = 0;
    let wsDecodeFailuresTotal = 0;
    let fallbackTotal = 0;
    let refreshExecutedTotal = 0;
    
    for (const count of this.wsLogsCount.values()) {
      wsLogsTotal += count;
    }
    for (const count of this.wsDecodedUpdatesCount.values()) {
      wsDecodedUpdatesTotal += count;
    }
    for (const count of this.wsDecodeFailuresCount.values()) {
      wsDecodeFailuresTotal += count;
    }
    for (const count of this.refreshExecutedCount.values()) {
      refreshExecutedTotal += count;
    }
    // fallbackTotal kept for backward compat (deprecated)
    for (const count of (this as any).fallbackCount?.values() || []) {
      fallbackTotal += count;
    }
    
    return { 
      ...this.state,
      totals: {
        wsLogsTotal,
        wsDecodedUpdatesTotal,
        wsDecodeFailuresTotal,
        fallbackTotal,
        refreshExecutedTotal,
        errorsCount: this.state.errorsCount
      }
    };
  }

  getPoolMetrics(pool: Address): PoolMetrics | undefined {
    const poolLower = pool.toLowerCase() as Address;
    const poolConfig = this.pools.get(poolLower);
    if (!poolConfig) return undefined;

    const state = this.poolStates.get(poolLower);
    const now = Date.now();
    
    const lastWsLog = this.lastWsLogAtMs.get(poolLower);
    const lastRefresh = this.lastRefreshAtMs.get(poolLower);
    const lastRefreshBlock = this.lastRefreshBlock.get(poolLower);
    
    // Compute staleness based on lastRefreshAt (not lastWsLogAt)
    let isStale = false;
    if (state) {
      if (lastRefresh !== undefined) {
        // Use refreshEveryBlocks * ~1s per block as staleness threshold
        const staleThresholdMs = this.opts.refreshEveryBlocks * 1000 * 2; // 2x refresh interval
        isStale = now - lastRefresh > staleThresholdMs;
      } else {
        // No refresh yet - stale if started long ago
        if (this.state.startedAtMs !== null && now - this.state.startedAtMs > 10000) {
          isStale = true;
        }
      }
    }

    return {
      pool: poolConfig.pool,
      family: poolConfig.family,
      kind: state?.kind,
      wsLogsCount: this.wsLogsCount.get(poolLower) || 0,
      wsDecodedUpdatesCount: this.wsDecodedUpdatesCount.get(poolLower) || 0,
      wsDecodeFailuresCount: this.wsDecodeFailuresCount.get(poolLower) || 0,
      lastWsLogAtMs: lastWsLog,
      lastWarmupAtMs: this.lastWarmupAtMs.get(poolLower),
      refreshExecutedCount: this.refreshExecutedCount.get(poolLower) || 0,
      lastRefreshAtMs: lastRefresh,
      lastRefreshBlock: lastRefreshBlock,
      wsLogAgoMs: lastWsLog ? now - lastWsLog : undefined,
      refreshAgoMs: lastRefresh ? now - lastRefresh : undefined,
      isStale
    };
  }

  async warmup(): Promise<void> {
    const startTime = Date.now();
    this.opts.log?.({ pools: this.pools.size }, 'Starting warmup');

    // Get current block number once
    const currentBlock = await this.httpClient.getBlockNumber();

    // Group pools by family for efficient batching
    const poolsByFamily = new Map<PoolFamily, PoolConfig[]>();
    for (const pool of this.pools.values()) {
      const family = pool.family;
      if (!poolsByFamily.has(family)) {
        poolsByFamily.set(family, []);
      }
      poolsByFamily.get(family)!.push(pool);
    }

    // Process pools with bounded concurrency
    const allPools = Array.from(this.pools.values());
    const semaphore = { count: 0 };
    const maxConcurrent = this.opts.maxConcurrentCalls;

    const processPool = async (pool: PoolConfig): Promise<void> => {
      const poolLower = pool.pool.toLowerCase() as Address;
      
      while (semaphore.count >= maxConcurrent) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      semaphore.count++;

      try {
        await this.refreshPoolState(pool, currentBlock, 'warmup_call');
        // Record warmup completion timestamp
        this.lastWarmupAtMs.set(poolLower, Date.now());
      } catch (e) {
        this.opts.log?.({ pool: pool.pool, error: (e as Error).message }, 'Warmup error');
        this.state.errorsCount++;
      } finally {
        semaphore.count--;
      }
    };

    await Promise.all(allPools.map(processPool));

    this.state.lastWarmupAtMs = Date.now();
    const elapsed = Date.now() - startTime;
    this.opts.log?.({ elapsed, pools: this.pools.size }, 'Warmup complete');
  }


  /**
   * Read Algebra globalState with fallback (using encodeFunctionData + call like algebraSpot.ts)
   * Returns sqrtPriceX96 and feePpm for Algebra pools
   * 
   * Fee unit handling:
   * - Algebra globalState returns fee as uint16
   * - The fee field is already in ppm (parts per million), NOT basis points
   * - Example: fee=756 means 756 ppm = 0.0756% (not 7.56%)
   * - So feePpm = fee (no conversion needed)
   * - Field index: globalState[2] (third element in tuple)
   */
  private async readAlgebraGlobalState(pool: Address, blockNumber: bigint): Promise<{ ok: true; sqrtPriceX96: bigint; feePpm: number } | { ok: false }> {
    const debugFees = process.env.DEBUG_FEES === '1';
    const allowHighFee = process.env.ALLOW_HIGH_ALGEBRA_FEE === '1';
    
    // Helper to validate fee (fee is already in ppm, no conversion needed)
    const validateAndConvertFee = (feeRaw: number, poolAddr: Address): number | null => {
      // Check for NaN/undefined
      if (typeof feeRaw !== 'number' || isNaN(feeRaw)) {
        const warnKey = `${poolAddr.toLowerCase()}:fee_nan`;
        if (!this.warnedPools.has(warnKey)) {
          this.warnedPools.add(warnKey);
          this.opts.log?.({ pool: poolAddr, feeRaw }, '[WARN] Algebra fee is NaN/undefined, skipping deterministic fee screening');
        }
        return null;
      }
      
      // Fee is already in ppm (no conversion needed)
      const feePpm = feeRaw;
      
      // Sanity check: feePpm > 10000 (1%) or feePpm == 0 is suspicious
      if (!allowHighFee && (feePpm > 10000 || feePpm === 0)) {
        const warnKey = `${poolAddr.toLowerCase()}:fee_suspicious`;
        if (!this.warnedPools.has(warnKey)) {
          this.warnedPools.add(warnKey);
          this.opts.log?.({ 
            pool: poolAddr, 
            feeRaw, 
            feePpm, 
            note: feePpm === 0 ? 'fee is zero' : `fee is ${(feePpm / 10000).toFixed(2)}% (suspiciously high)`,
            action: 'skipping deterministic fee screening (set ALLOW_HIGH_ALGEBRA_FEE=1 to override)'
          }, '[WARN] Algebra fee outside expected range');
        }
        return null;
      }
      
      if (debugFees) {
        this.opts.log?.({ pool: poolAddr, feeRaw, feePpm, unit: 'ppm (already in ppm, no conversion)' }, '[DEBUG_FEES] Algebra fee decoded');
      }
      
      return feePpm;
    };
    
    // Attempt 1: Direct readContract
    try {
      const globalState = await this.httpClient.readContract({
        address: pool,
        abi: IAlgebraPool,
        functionName: 'globalState',
        args: [],
        blockNumber
      }) as [bigint, number, number, number, number, number, boolean];
      
      const sqrtPriceX96 = globalState[0];
      const feeRaw = globalState[2]; // uint16 fee in ppm (field index 2)
      
      if (debugFees) {
        this.opts.log?.({ pool, feeRaw, globalStateFields: globalState.length }, '[DEBUG_FEES] Algebra globalState raw');
      }
      
      // Fee is already in ppm, no conversion needed
      const feePpm = validateAndConvertFee(feeRaw, pool);
      if (feePpm === null) {
        return { ok: false };
      }
      
      return { ok: true, sqrtPriceX96, feePpm };
    } catch (e) {
      // Attempt 2: encodeFunctionData + call (from algebraSpot.ts)
      try {
        const gsAbi = [{
          type: 'function',
          name: 'globalState',
          stateMutability: 'view',
          inputs: [],
          outputs: [
            { type: 'uint160' },
            { type: 'int24' },
            { type: 'uint16' },  // fee (basis points)
            { type: 'uint16' },
            { type: 'uint8' },
            { type: 'uint8' },
            { type: 'bool' }
          ]
        }] as const;

        const calldata = encodeFunctionData({
          abi: gsAbi,
          functionName: 'globalState',
          args: []
        });

        const result = await this.httpClient.call({
          to: pool,
          data: calldata,
          blockNumber
        });

        if (!result.data || result.data === '0x') {
          return { ok: false };
        }

        // Decode manually - extract sqrtPriceX96 (first 32 bytes) and fee (third 32 bytes)
        const data = result.data;
        const priceHex = data.slice(2, 66); // Skip '0x', take 32 bytes (64 hex chars)
        const sqrtPriceX96 = BigInt('0x' + priceHex);
        
        // Extract fee (uint16) from position 130-194 (third 32-byte slot)
        const feeHex = data.slice(130, 194); // Skip '0x' + 2*32 bytes, take next 32 bytes
        const feeRaw = Number(BigInt('0x' + feeHex));
        
        if (debugFees) {
          this.opts.log?.({ pool, feeRaw, feeHex, note: 'fee is already in ppm' }, '[DEBUG_FEES] Algebra fee decoded from manual hex');
        }
        
        // Fee is already in ppm, no conversion needed
        const feePpm = validateAndConvertFee(feeRaw, pool);
        if (feePpm === null) {
          return { ok: false };
        }

        return { ok: true, sqrtPriceX96, feePpm };
      } catch (e2) {
        return { ok: false };
      }
    }
  }

  /**
   * Generate meaningful key for state (for dedupe)
   * Only meaningful fields, not blockNumber/source
   */
  private getMeaningfulKey(state: PoolState): string {
    if (state.kind === 'v2') {
      return `${state.reserve0 ?? ''}/${state.reserve1 ?? ''}`;
    } else if (state.kind === 'v3') {
      return `${state.sqrtPriceX96 ?? ''}/${state.tick ?? ''}/${state.liquidity ?? ''}`;
    } else if (state.kind === 'algebra') {
      // Algebra: no tick
      return `${state.sqrtPriceX96 ?? ''}/${state.liquidity ?? ''}`;
    }
    return 'unknown';
    // Note: feePpm is not included in meaningful key since it's constant for a pool
  }

  /**
   * Check if meaningful state changed (for emit dedupe)
   */
  private meaningfulStateChanged(poolLower: Address, next: PoolState): boolean {
    const nextKey = this.getMeaningfulKey(next);
    const prevKey = this.lastEmittedKey.get(poolLower);
    
    if (prevKey === undefined) return true; // First emit
    return nextKey !== prevKey;
  }

  private async refreshPoolState(
    pool: PoolConfig,
    blockNumber: bigint,
    source: 'warmup_call' | 'ws_refresh' | 'block_refresh' | 'fallback_call'
  ): Promise<void> {
    const poolLower = pool.pool.toLowerCase() as Address;
    let state: PoolState;
    let computedKind: PoolStateKind = pool.family === 'univ2' ? 'v2' : pool.family === 'univ3' ? 'v3' : pool.family === 'algebra' ? 'algebra' : 'unknown';

    try {
      if (pool.family === 'univ2') {
        // V2: getReserves()
        const reserves = await this.httpClient.readContract({
          address: pool.pool,
          abi: IUniswapV2Pair,
          functionName: 'getReserves',
          args: [],
          blockNumber
        }) as [bigint, bigint, number];

        state = {
          pool: pool.pool,
          kind: 'v2',
          blockNumber,
          updatedAtMs: Date.now(),
          reserve0: reserves[0],
          reserve1: reserves[1],
          source
        };
      } else if (pool.family === 'univ3') {
        // V3: slot0() with variant fallback (Hybra uses 6-field, standard uses 7-field)
        let slot0: any = null;
        let liquidity: bigint | undefined;
        const isHybra = pool.variant === 'hybra';
        
        // Try Hybra ABI first if variant is hybra, otherwise try standard
        if (isHybra) {
          try {
            slot0 = await this.httpClient.readContract({
              address: pool.pool,
              abi: IHybraCLPool,
              functionName: 'slot0',
              args: [],
              blockNumber
            });
          } catch (e: any) {
            // Hybra failed, try standard as fallback
            try {
              slot0 = await this.httpClient.readContract({
                address: pool.pool,
                abi: IUniswapV3Pool,
                functionName: 'slot0',
                args: [],
                blockNumber
              }) as [bigint, number, number, number, number, number, boolean];
            } catch (e2: any) {
              // Both failed
              const lastLog = this.errorLogTimestamps.get(poolLower) || 0;
              if (Date.now() - lastLog > 60000) {
                this.opts.log?.({ pool: pool.pool, error: e2.message }, 'V3 slot0 failed (both Hybra and standard), marking as unknown');
                this.errorLogTimestamps.set(poolLower, Date.now());
              }
              computedKind = 'unknown';
            }
          }
        } else {
          // Standard V3: try standard first, then Hybra as fallback
          try {
            slot0 = await this.httpClient.readContract({
              address: pool.pool,
              abi: IUniswapV3Pool,
              functionName: 'slot0',
              args: [],
              blockNumber
            }) as [bigint, number, number, number, number, number, boolean];
          } catch (e: any) {
            // Standard failed, try Hybra as fallback
            try {
              slot0 = await this.httpClient.readContract({
                address: pool.pool,
                abi: IHybraCLPool,
                functionName: 'slot0',
                args: [],
                blockNumber
              });
            } catch (e2: any) {
              // Both failed
              const lastLog = this.errorLogTimestamps.get(poolLower) || 0;
              if (Date.now() - lastLog > 60000) {
                this.opts.log?.({ pool: pool.pool, error: e2.message }, 'V3 slot0 failed (both standard and Hybra), marking as unknown');
                this.errorLogTimestamps.set(poolLower, Date.now());
              }
              computedKind = 'unknown';
            }
          }
        }

        if (slot0) {
          try {
            // Use appropriate ABI for liquidity() based on what worked
            const abiForLiquidity = isHybra && Array.isArray(slot0) && slot0.length === 6 ? IHybraCLPool : IUniswapV3Pool;
            liquidity = await this.httpClient.readContract({
              address: pool.pool,
              abi: abiForLiquidity,
              functionName: 'liquidity',
              args: [],
              blockNumber
            }) as bigint;
          } catch {
            // liquidity() optional
            liquidity = undefined;
          }

          // Handle both 6-field (Hybra) and 7-field (standard) slot0
          const sqrtPriceX96 = Array.isArray(slot0) ? slot0[0] : (slot0 as any).sqrtPriceX96;
          const tick = Array.isArray(slot0) ? slot0[1] : (slot0 as any).tick;

          // Read fee from pool contract (UniV3 fee is uint24, stored in pool contract)
          let feePpm: number | undefined;
          try {
            const poolFee = await this.httpClient.readContract({
              address: pool.pool,
              abi: IUniswapV3Pool,
              functionName: 'fee',
              args: [],
              blockNumber
            }) as bigint;
            // UniV3 fee is already in the right units: 2000 = 0.2% = 2000 ppm
            feePpm = Number(poolFee);
          } catch {
            // fee() read failed - use undefined (will fall back to metadata/poolRef.fee in screening)
            feePpm = undefined;
          }

          state = {
            pool: pool.pool,
            kind: 'v3',
            blockNumber,
            updatedAtMs: Date.now(),
            sqrtPriceX96: sqrtPriceX96 as bigint,
            tick: tick as number,
            liquidity,
            feePpm,
            source
          };
        } else {
          // Failed to read - create unknown state
          state = {
            pool: pool.pool,
            kind: 'unknown',
            blockNumber,
            updatedAtMs: Date.now(),
            source
          };
        }
      } else if (pool.family === 'algebra') {
        // Algebra: globalState() with fallback
        const gsResult = await this.readAlgebraGlobalState(pool.pool, blockNumber);
        
        let liquidity: bigint | undefined;
        if (gsResult.ok) {
          try {
            liquidity = await this.httpClient.readContract({
              address: pool.pool,
              abi: IAlgebraPool,
              functionName: 'liquidity',
              args: [],
              blockNumber
            }) as bigint;
          } catch {
            // liquidity() optional
            liquidity = undefined;
          }

          // Only set feePpm if it's valid (readAlgebraGlobalState returns null for invalid fees)
          state = {
            pool: pool.pool,
            kind: 'algebra',
            blockNumber,
            updatedAtMs: Date.now(),
            sqrtPriceX96: gsResult.sqrtPriceX96,
            // Algebra: do NOT set tick (it's unreliable)
            liquidity,
            feePpm: gsResult.feePpm, // Will be undefined if validation failed
            source
          };
        } else {
          // All attempts failed - mark as unknown (rate limit logs)
          const lastLog = this.errorLogTimestamps.get(poolLower) || 0;
          if (Date.now() - lastLog > 60000) { // Log once per minute max
            this.opts.log?.({ pool: pool.pool }, 'Algebra globalState failed, marking as unknown');
            this.errorLogTimestamps.set(poolLower, Date.now());
          }
          computedKind = 'unknown';
          state = {
            pool: pool.pool,
            kind: 'unknown',
            blockNumber,
            updatedAtMs: Date.now(),
            source
          };
        }
      } else {
        // Unknown family - skip
        return;
      }

      // Update computed kind if it changed
      if (computedKind !== state.kind) {
        state.kind = computedKind;
      }

      // Always update internal state (for staleness tracking)
      this.poolStates.set(poolLower, state);

      // Emit only if meaningful fields changed
      if (this.meaningfulStateChanged(poolLower, state)) {
        this.lastEmittedKey.set(poolLower, this.getMeaningfulKey(state));
        this.state.updatesCount++;

        // Notify callbacks
        for (const cb of this.updateCallbacks) {
          try {
            cb(state);
          } catch (e) {
            this.opts.log?.({ error: e }, 'Update callback error');
          }
        }
      }
    } catch (e) {
      this.opts.log?.({ pool: pool.pool, error: (e as Error).message }, 'Refresh error');
      this.state.errorsCount++;
      // Don't throw - allow warmup to continue for other pools
      // Mark as unknown if not already set
      if (!this.poolStates.has(poolLower)) {
        const unknownState: PoolState = {
          pool: pool.pool,
          kind: 'unknown',
          blockNumber,
          updatedAtMs: Date.now(),
          source
        };
        this.poolStates.set(poolLower, unknownState);
      }
    }
  }

  async start(): Promise<void> {
    if (this.state.startedAtMs !== null) {
      return;
    }

    this.state.startedAtMs = Date.now();

    // Setup BlockClock if refreshMode includes "block" or "hybrid"
    const needsBlockClock = this.opts.refreshMode === 'block' || this.opts.refreshMode === 'hybrid';
    if (needsBlockClock) {
      if (!this.blockClock) {
        // Create our own BlockClock
        const { BlockClock } = await import('./blockClock.js');
        this.blockClock = new BlockClock({
          wsUrl: this.opts.wsUrl,
          httpUrl: this.opts.httpUrl,
          prefer: ['ws_newHeads', 'http_poll'],
          pollIntervalMs: 1000,
          log: this.opts.log
        });
        this.blockClockOwned = true;
      }

      // Subscribe to block ticks
      this.blockClockUnsubscribe = this.blockClock.onTick((tick: BlockTick) => {
        this.handleBlockTick(tick);
      });

      // Start BlockClock
      try {
        await this.blockClock.start();
        this.opts.log?.({ mode: this.blockClock.getState().mode }, 'BlockClock started');
      } catch (e) {
        this.opts.log?.({ error: (e as Error).message }, 'BlockClock start failed');
        this.state.errorsCount++;
        // Continue with WS-only mode if block clock fails
        if (this.opts.refreshMode === 'block') {
          // Block-only mode failed, fall back to HTTP polling
          this.setupHttpPollFallback();
          return;
        }
      }
    }

    // Setup WS subscriptions if refreshMode includes "ws" or "hybrid"
    const needsWs = this.opts.refreshMode === 'ws' || this.opts.refreshMode === 'hybrid';
    if (needsWs) {
      // Connect WS
      this.wsClient = new WsRpcClient(this.opts.wsUrl, this.opts.log);
      try {
        await this.wsClient.connect();
        this.state.wsConnected = true;
      } catch (e) {
        this.opts.log?.({ error: (e as Error).message }, 'WS connect failed');
        this.state.wsConnected = false;
        this.state.errorsCount++;
        // Continue with block-only mode if WS fails
        if (this.opts.refreshMode === 'ws') {
          return;
        }
      }

      // Smoke test if enabled
      if (this.opts.smokeLogs && this.wsClient) {
        await this.runSmokeTest();
      }

      // Subscribe to logs only if smoke test passed (or wasn't run)
      if (this.state.wsConnected && this.wsClient && !this.wsLogsBroken) {
        try {
          await this.subscribeToLogs();
        } catch (e) {
          this.opts.log?.({ error: (e as Error).message }, 'Subscribe to logs failed');
          this.state.wsConnected = false;
          this.state.errorsCount++;
        }
      } else if (this.wsLogsBroken) {
        this.opts.log?.({}, 'Skipping per-pool subscriptions due to smoke test failure');
      }
    }
  }

  /**
   * Handle BlockClock tick - trigger refresh rounds
   */
  private handleBlockTick(tick: BlockTick): void {
    // Skip reorgs and duplicates for refresh scheduling
    if (tick.isReorg || tick.isDuplicate) {
      return;
    }

    this.state.lastBlockTick = {
      blockNumber: tick.blockNumber,
      timestamp: tick.timestamp
    };
    this.state.blockTicksCount++;

    // Check if we should trigger a refresh round
    const blockNum = Number(tick.blockNumber);
    const shouldRefresh = blockNum % this.opts.refreshEveryBlocks === 0;
    if (shouldRefresh && !this.refreshRoundInProgress) {
      this.scheduleRefreshAll('block_round', tick.blockNumber);
    }
  }

  /**
   * Schedule refresh for all pools (block-based round)
   */
  private async scheduleRefreshAll(reason: string, blockNumber: bigint): Promise<void> {
    if (this.refreshRoundInProgress) {
      // Coalesce: if a round is already in progress, skip
      return;
    }

    this.refreshRoundInProgress = true;
    this.state.refreshRoundsCount++;

    this.opts.log?.({ reason, blockNumber: blockNumber.toString(), pools: this.pools.size }, 'Scheduling refresh round');

    const poolsToRefresh = Array.from(this.pools.values());
    const maxConcurrent = this.opts.refreshConcurrency;
    const semaphore = { count: 0 };

    const refreshPool = async (pool: PoolConfig) => {
      while (semaphore.count >= maxConcurrent) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      semaphore.count++;

      try {
        await this.refreshPool(pool, 'block_refresh', blockNumber);
      } catch (e) {
        // Ignore individual errors (already logged in refreshPool)
      } finally {
        semaphore.count--;
      }
    };

    await Promise.all(poolsToRefresh.map(refreshPool));
    this.refreshRoundInProgress = false;
  }

  /**
   * Schedule refresh for a single pool (WS-triggered, debounced)
   */
  private scheduleRefreshPool(pool: Address, reason: string, blockNumber: bigint): void {
    const poolLower = pool.toLowerCase() as Address;
    
    // Check cooldown
    const lastCooldown = this.lastRefreshCooldown.get(poolLower) || 0;
    const now = Date.now();
    if (now - lastCooldown < this.opts.refreshCooldownMs) {
      // Still in cooldown, but update queue with latest block
      this.refreshQueue.set(poolLower, { reason, blockNumber });
      return;
    }

    // Clear existing debounce timer
    const existingTimer = this.refreshDebounceTimers.get(poolLower);
    if (existingTimer) {
      clearTimeout(existingTimer);
    }

    // Update queue
    this.refreshQueue.set(poolLower, { reason, blockNumber });

    // Set debounce timer
    const timer = setTimeout(async () => {
      this.refreshDebounceTimers.delete(poolLower);
      const queued = this.refreshQueue.get(poolLower);
      if (!queued) return;

      this.refreshQueue.delete(poolLower);
      const poolConfig = this.pools.get(poolLower);
      if (!poolConfig) return;

      try {
        await this.refreshPool(poolConfig, 'ws_refresh', queued.blockNumber);
      } catch (e) {
        // Ignore errors (already logged)
      }
    }, this.opts.refreshDebounceMs);

    this.refreshDebounceTimers.set(poolLower, timer);
  }

  /**
   * Refresh a single pool (unified method)
   */
  private async refreshPool(pool: PoolConfig, source: 'block_refresh' | 'ws_refresh', blockNumber: bigint): Promise<void> {
    const poolLower = pool.pool.toLowerCase() as Address;
    
    // Update cooldown
    this.lastRefreshCooldown.set(poolLower, Date.now());
    
    // Execute refresh
    await this.refreshPoolState(pool, blockNumber, source);
    
    // Update metrics
    this.refreshExecutedCount.set(poolLower, (this.refreshExecutedCount.get(poolLower) || 0) + 1);
    this.lastRefreshAtMs.set(poolLower, Date.now());
    this.lastRefreshBlock.set(poolLower, blockNumber);
  }

  /**
   * HTTP polling fallback if BlockClock fails in block-only mode
   */
  private setupHttpPollFallback(): void {
    const pollInterval = this.opts.refreshEveryBlocks * 1000; // Rough estimate: 1 block per second
    const timer = setInterval(async () => {
      try {
        const currentBlock = await this.httpClient.getBlockNumber();
        await this.scheduleRefreshAll('http_poll_fallback', currentBlock);
      } catch (e) {
        this.opts.log?.({ error: (e as Error).message }, 'HTTP poll fallback error');
      }
    }, pollInterval);
    
    // Store timer for cleanup
    (this as any).httpPollTimer = timer;
  }

  /**
   * Smoke test: subscribe to all logs for 3 seconds to verify WS works
   */
  private async runSmokeTest(): Promise<void> {
    if (!this.wsClient) return;

    let smokeCount = 0;
    let smokeSubId: string | null = null;

    try {
      // Subscribe to all logs (empty filter object - no address/topics means all logs)
      smokeSubId = await this.wsClient.subscribe('logs', {}, (log: any) => {
        smokeCount++;
        this.subscriptionMessageCount++;
      });

      this.opts.log?.({ subscriptionId: smokeSubId }, '[SMOKE] Subscribed to all logs, waiting 3s...');

      // Wait 3 seconds
      await new Promise(resolve => setTimeout(resolve, 3000));

      // Unsubscribe
      if (smokeSubId) {
        await this.wsClient.unsubscribe(smokeSubId);
      }

      if (smokeCount > 0) {
        this.opts.log?.({ count: smokeCount }, '[SMOKE] ws logs received');
      } else {
        this.opts.log?.({}, '[SMOKE FAIL] no ws logs received; disabling ws subscriptions + using http fallback only');
        this.wsLogsBroken = true;
        this.state.wsConnected = false; // Mark as disconnected to prevent false confidence
      }
    } catch (e) {
      this.opts.log?.({ error: (e as Error).message }, '[SMOKE] smoke test failed');
      this.wsLogsBroken = true;
      this.state.wsConnected = false;
      if (smokeSubId) {
        try {
          await this.wsClient.unsubscribe(smokeSubId);
        } catch {
          // Ignore unsubscribe errors
        }
      }
    }
  }

  private async subscribeToLogs(): Promise<void> {
    if (!this.wsClient) return;

    const logAddresses = this.opts.logAddresses || Array.from(this.pools.keys());

    if (this.opts.addressOnlyLogs) {
      // Address-only subscription (no topics) - most reliable
      try {
        const subId = await this.wsClient.subscribe('logs', {
          address: logAddresses
        }, (log: any) => {
          this.handleAddressOnlyLog(log);
        });
        this.wsSubscriptions.push(subId);
        this.opts.log?.({ pools: logAddresses.length }, 'Subscribed to address-only logs');
      } catch (e) {
        this.opts.log?.({ error: (e as Error).message }, 'Address-only subscription failed');
        throw e;
      }
    } else {
      // Legacy per-family subscriptions with topics (kept for backward compat)
      if (this.opts.logMode === 'per_family') {
        const v2Pools = Array.from(this.pools.values()).filter(p => p.family === 'univ2');
        const v3Pools = Array.from(this.pools.values()).filter(p => p.family === 'univ3');
        const algebraPools = Array.from(this.pools.values()).filter(p => p.family === 'algebra');

        if (v2Pools.length > 0) {
          const v2Addresses = v2Pools.map(p => p.pool);
          try {
            const subId = await this.wsClient.subscribe('logs', {
              address: v2Addresses,
              topics: [SYNC_TOPIC]
            }, (log: any) => {
              this.recordWsActivity(log);
              this.handleSyncLog(log);
            });
            this.wsSubscriptions.push(subId);
          } catch (e) {
            this.opts.log?.({ error: (e as Error).message }, 'V2 subscription failed');
            throw e;
          }
        }

        if (v3Pools.length > 0) {
          const v3Addresses = v3Pools.map(p => p.pool);
          try {
            const subId = await this.wsClient.subscribe('logs', {
              address: v3Addresses,
              topics: [SWAP_V3_TOPIC]
            }, (log: any) => {
              this.recordWsActivity(log);
              this.handleSwapV3Log(log);
            });
            this.wsSubscriptions.push(subId);
          } catch (e) {
            this.opts.log?.({ error: (e as Error).message }, 'V3 subscription failed');
            throw e;
          }
        }

        if (algebraPools.length > 0) {
          const algebraAddresses = algebraPools.map(p => p.pool);
          try {
            const subId = await this.wsClient.subscribe('logs', {
              address: algebraAddresses
            }, (log: any) => {
              this.recordWsActivity(log);
              this.handleAlgebraLog(log);
            });
            this.wsSubscriptions.push(subId);
          } catch (e) {
            this.opts.log?.({ error: (e as Error).message }, 'Algebra subscription failed');
            throw e;
          }
        }
      } else {
        try {
          const subId = await this.wsClient.subscribe('logs', {
            address: logAddresses
          }, (log: any) => {
            this.recordWsActivity(log);
            this.handleGenericLog(log);
          });
          this.wsSubscriptions.push(subId);
        } catch (e) {
          this.opts.log?.({ error: (e as Error).message }, 'Generic subscription failed');
          throw e;
        }
      }
    }
  }

  /**
   * Handle address-only log (triggers refresh, no decode)
   */
  private handleAddressOnlyLog(log: any): void {
    const poolAddress = (log.address || log.address) as Address;
    const poolLower = poolAddress.toLowerCase() as Address;
    
    // Only process if this is a tracked pool
    if (!this.pools.has(poolLower)) return;

    // Track WS activity
    this.wsLogsCount.set(poolLower, (this.wsLogsCount.get(poolLower) || 0) + 1);
    this.lastWsLogAtMs.set(poolLower, Date.now());

    // Schedule debounced refresh
    const blockNumber = BigInt(log.blockNumber || 0);
    this.scheduleRefreshPool(poolLower, 'ws_refresh', blockNumber);
  }

  /**
   * Record WS activity for any log (called before decode)
   * Used by legacy topic-filtered subscriptions
   */
  private recordWsActivity(log: any): void {
    const poolAddress = (log.address || log.address) as Address;
    const poolLower = poolAddress.toLowerCase() as Address;
    
    // Only track if this is a pool we're monitoring
    if (!this.pools.has(poolLower)) return;
    
    const now = Date.now();
    
    // Increment WS logs counter
    this.wsLogsCount.set(poolLower, (this.wsLogsCount.get(poolLower) || 0) + 1);
    
    // Update timestamps (informational only)
    this.lastWsLogAtMs.set(poolLower, now);
  }

  private handleSyncLog(log: any): void {
    try {
      const poolAddress = (log.address || log.address) as Address;
      const poolLower = poolAddress.toLowerCase() as Address;
      const pool = this.pools.get(poolLower);
      
      if (!pool || pool.family !== 'univ2') return;

      // WS activity already recorded in subscription callback

      let decoded: any;
      try {
        decoded = decodeEventLog({
          abi: [SYNC_EVENT],
          data: log.data as Hex,
          topics: log.topics as [Hex, ...Hex[]]
        });
      } catch (e) {
        // Decode failed - increment counter but don't crash
        this.wsDecodeFailuresCount.set(poolLower, (this.wsDecodeFailuresCount.get(poolLower) || 0) + 1);
        return;
      }

      const blockNumber = BigInt(log.blockNumber || log.blockNumber);

      const state: PoolState = {
        pool: poolAddress,
        kind: 'v2',
        blockNumber,
        updatedAtMs: Date.now(),
        reserve0: (decoded.args as any).reserve0,
        reserve1: (decoded.args as any).reserve1,
        source: 'ws_refresh'
      };

      // Always update internal state
      this.poolStates.set(poolLower, state);

      // Emit only if meaningful fields changed
      if (this.meaningfulStateChanged(poolLower, state)) {
        this.lastEmittedKey.set(poolLower, this.getMeaningfulKey(state));
        this.state.updatesCount++;

        for (const cb of this.updateCallbacks) {
          try {
            cb(state);
          } catch (e) {
            this.opts.log?.({ error: e }, 'Update callback error');
          }
        }
      }
    } catch (e) {
      this.opts.log?.({ error: (e as Error).message }, 'Sync log handler error');
      this.state.errorsCount++;
    }
  }

  private handleSwapV3Log(log: any): void {
    try {
      const poolAddress = (log.address || log.address) as Address;
      const poolLower = poolAddress.toLowerCase() as Address;
      const pool = this.pools.get(poolLower);
      
      if (!pool || pool.family !== 'univ3') return;

      // WS activity already recorded in subscription callback

      let decoded: any;
      try {
        decoded = decodeEventLog({
          abi: [SWAP_V3_EVENT],
          data: log.data as Hex,
          topics: log.topics as [Hex, ...Hex[]]
        });
      } catch (e) {
        // Decode failed - increment counter but don't crash
        this.wsDecodeFailuresCount.set(poolLower, (this.wsDecodeFailuresCount.get(poolLower) || 0) + 1);
        return;
      }

      const blockNumber = BigInt(log.blockNumber || log.blockNumber);
      const args = decoded.args as any;

      const state: PoolState = {
        pool: poolAddress,
        kind: 'v3',
        blockNumber,
        updatedAtMs: Date.now(),
        sqrtPriceX96: args.sqrtPriceX96,
        tick: args.tick,
        liquidity: args.liquidity,
        source: 'ws_refresh'
      };

      // Always update internal state
      this.poolStates.set(poolLower, state);

      // Emit only if meaningful fields changed
      if (this.meaningfulStateChanged(poolLower, state)) {
        this.lastEmittedKey.set(poolLower, this.getMeaningfulKey(state));
        this.state.updatesCount++;

        for (const cb of this.updateCallbacks) {
          try {
            cb(state);
          } catch (e) {
            this.opts.log?.({ error: e }, 'Update callback error');
          }
        }
      }
    } catch (e) {
      this.opts.log?.({ error: (e as Error).message }, 'Swap V3 log decode error');
      this.state.errorsCount++;
    }
  }

  private handleAlgebraLog(log: any): void {
    // Legacy handler for topic-filtered subscriptions
    // In address-only mode, this is not used (handleAddressOnlyLog is used instead)
    const poolAddress = (log.address || log.address) as Address;
    const poolLower = poolAddress.toLowerCase() as Address;
    const pool = this.pools.get(poolLower);
    
    if (!pool || pool.family !== 'algebra') return;

    // Schedule debounced refresh (same as address-only)
    const blockNumber = BigInt(log.blockNumber || 0);
    this.scheduleRefreshPool(poolLower, 'ws_refresh', blockNumber);
  }

  private handleGenericLog(log: any): void {
    const poolAddress = (log.address || log.address) as Address;
    const poolLower = poolAddress.toLowerCase() as Address;
    const pool = this.pools.get(poolLower);
    
    if (!pool) return;

    // Try to decode based on family
    if (pool.family === 'univ2') {
      this.handleSyncLog(log);
    } else if (pool.family === 'univ3') {
      this.handleSwapV3Log(log);
    } else if (pool.family === 'algebra') {
      this.handleAlgebraLog(log);
    }
  }

  // Old setupStalenessCheck removed - replaced by block-based refresh rounds

  stop(): void {
    if (this.state.startedAtMs === null) {
      return;
    }

    // Unsubscribe from BlockClock
    if (this.blockClockUnsubscribe) {
      this.blockClockUnsubscribe();
      this.blockClockUnsubscribe = null;
    }

    // Stop BlockClock if we own it
    if (this.blockClock && this.blockClockOwned) {
      this.blockClock.stop();
      this.blockClock = null;
    }

    // Unsubscribe from WS
    if (this.wsClient) {
      for (const subId of this.wsSubscriptions) {
        this.wsClient.unsubscribe(subId).catch(() => {});
      }
      this.wsSubscriptions = [];
      this.wsClient.close();
      this.wsClient = null;
    }

    // Clear debounce timers
    for (const timer of this.refreshDebounceTimers.values()) {
      clearTimeout(timer);
    }
    this.refreshDebounceTimers.clear();

    // Clear HTTP poll fallback timer if exists
    if ((this as any).httpPollTimer) {
      clearInterval((this as any).httpPollTimer);
      (this as any).httpPollTimer = null;
    }

    this.state.wsConnected = false;
    this.state.startedAtMs = null;

    this.opts.log?.({ 
      updates: this.state.updatesCount,
      errors: this.state.errorsCount,
      blockTicks: this.state.blockTicksCount,
      refreshRounds: this.state.refreshRoundsCount
    }, 'PoolStateStore stopped');
  }
}

