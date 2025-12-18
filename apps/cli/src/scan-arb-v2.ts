#!/usr/bin/env tsx

/**
 * Arbitrage Scanner v2
 * 
 * New architecture with:
 * - Batched multicall state reads
 * - Canonical pair indexing
 * - At-size quote evaluation
 * - Structured JSON output
 * 
 * Usage:
 *   npx tsx src/scan-arb-v2.ts --scan                    # Scan using cached pools
 *   npx tsx src/scan-arb-v2.ts --scan --json             # Output JSON candidates
 *   npx tsx src/scan-arb-v2.ts --scan --size=100         # Custom notional sizes
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { 
  createPublicClient, http, defineChain, parseUnits,
  type Address, type PublicClient
} from 'viem';
import {
  // State reading
  readPoolStatesBatch,
  estimateBatchCU,
  type PoolMeta,
  type PoolState,
  type PoolFamily,
  type V2PoolState,
  type V3PoolState,
  // Health tracking
  initHealthTracking,
  recordSuccess,
  recordFailure,
  isQuarantined,
  filterQuarantined,
  getHealthStats,
  getQuarantinedPools,
  formatHealthRecord,
  // Quote
  quoteExactIn,
  // Pair indexing
  buildPairIndex,
  getArbitrageablePairs,
  setTokenSymbol,
  type PairGroup,
  // Evaluation
  evaluateAllPairs,
  DEFAULT_GAS_COST_USD,
  type ArbEvalCandidate,
  type ArbCandidate,
  type ArbStep,
  type ArbPlan,
  type SwapLegPlan,
  chooseRefPool,
  getProfileByKey,
  usdToTokenAmount,
  SCANNER_CONFIG,
  buildSwapCallFromProfile,
  // Ranking
  rankCandidates,
  deduplicateCandidates,
  formatCandidate,
  // Classification
  classifyPool,
  // DexScreener
  fetchPairsByToken,
  getPairPriceUsd,
} from '@amm-arb-bot/core';

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

const CACHE_DIR = resolve(__dirname, '../../../.cache');
const POOLS_CACHE = resolve(CACHE_DIR, 'discovered-pools.json');
const META_CACHE = resolve(CACHE_DIR, 'pool-metadata.json');
const HEALTH_CACHE = resolve(CACHE_DIR, 'pool-health.json');
const CANDIDATES_OUTPUT = resolve(CACHE_DIR, 'candidates.json');
const PAIR_REF_POOL_OUTPUT = resolve(CACHE_DIR, 'pair-ref-pool.json');
const WHYPE_ROUTE_POOLS_CACHE = resolve(CACHE_DIR, 'whype-route-pools.json');

/** Default notional sizes in HYPE (human-readable, will be converted to wei) */
const NOTIONALS_HYPE = [0.5, 1, 2.5, 5, 10, 25, 50];

/** Minimum profit threshold in bps */
const MIN_PROFIT_BPS = 5;

/** Known stablecoin addresses (lowercase) */
const STABLECOINS: Record<string, number> = {
  '0xb88339cb7199b77e23db6e890353e22632ba630f': 1.0, // USDC
  '0x111111a1a0667d36bd57c0a9f569b98057111111': 1.0, // USDH
  '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb': 1.0, // USDT0
  '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34': 1.0, // USDe
};

/** WHYPE address */
const WHYPE = '0x5555555555555555555555555555555555555555'.toLowerCase();

const USE_ADAPTER_ENCODING = process.env.USE_ADAPTER_ENCODING !== 'false';

type WhypeRoutePool = {
  pool: string;
  dexId: string;
  family: PoolMeta['family'];
  router: string;
  token0: string;
  token1: string;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;
  stable?: boolean;
  whypeIsToken0: boolean;
  liquidityUsd: number;
};

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

interface CachedPool {
  address: string;
  dexId: string;
  baseToken: string;
  quoteToken: string;
  baseSymbol: string;
  quoteSymbol: string;
  initialTvl: number;
  initialVol24h: number;
  discoveredAt: number;
}

interface CachedMetadata {
  address: string;
  family: PoolFamily;
  token0: string;
  token1: string;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;
  stable?: boolean;
  dexId?: string;
  cachedAt: number;
}

function inferRouterForDex(dexId: string, family: PoolFamily): Address | null {
  const candidates: string[] = [];
  if (family === 'univ3') candidates.push(`${dexId}_v3`, `${dexId}_v3_tick`, `${dexId}_v3_ts`);
  if (family === 'univ2') candidates.push(`${dexId}_v2`, dexId);
  if (family === 'algebra') candidates.push(`${dexId}_algebra`);
  if (family === 'solidly') candidates.push(`${dexId}_solidly`, `${dexId}_v2`);

  for (const key of candidates) {
    try {
      const p = getProfileByKey(key);
      return p.router as Address;
    } catch {}
  }
  return null;
}

function inferProfileKeyForDex(dexId: string, family: PoolFamily): string | null {
  const candidates: string[] = [];
  if (family === 'univ3') candidates.push(`${dexId}_v3`, `${dexId}_v3_tick`, `${dexId}_v3_ts`);
  if (family === 'univ2') candidates.push(`${dexId}_v2`, dexId);
  if (family === 'algebra') candidates.push(`${dexId}_algebra`, dexId);
  if (family === 'solidly') candidates.push(`${dexId}_solidly`, `${dexId}_v2`, dexId);
  for (const key of candidates) {
    try {
      getProfileByKey(key);
      return key;
    } catch {}
  }
  return null;
}

function bpsMulFloor(x: bigint, bps: number): bigint {
  // x * (1 - bps/1e4)
  const keep = 10_000n - BigInt(bps);
  return (x * keep) / 10_000n;
}

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function arg(k: string, d?: string): string | undefined {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
}

function hasFlag(k: string): boolean {
  return process.argv.includes(`--${k}`);
}

function ensureCacheDir(): void {
  if (!existsSync(CACHE_DIR)) {
    mkdirSync(CACHE_DIR, { recursive: true });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// TIMING
// ═══════════════════════════════════════════════════════════════════════════════

type TimingEntry = { name: string; ms: number };

function formatMs(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

class StepTimer {
  private readonly t0 = Date.now();
  private readonly entries: TimingEntry[] = [];

  start(): number {
    return Date.now();
  }

  end(name: string, startedAt: number): number {
    const ms = Date.now() - startedAt;
    this.entries.push({ name, ms });
    return ms;
  }

  summary(extra?: Record<string, number | string>): void {
    const total = Date.now() - this.t0;
    console.log('\n═══════════════════════════════════════════════════════════════');
    console.log('TIMING SUMMARY');
    console.log('═══════════════════════════════════════════════════════════════');

    const maxName = Math.max(10, ...this.entries.map(e => e.name.length));
    for (const e of this.entries) {
      const pct = total > 0 ? ((e.ms / total) * 100).toFixed(1) : '0.0';
      console.log(`  ${e.name.padEnd(maxName)}  ${formatMs(e.ms).padStart(8)}  (${pct}%)`);
    }
    console.log(`  ${'TOTAL'.padEnd(maxName)}  ${formatMs(total).padStart(8)}`);

    if (extra && Object.keys(extra).length > 0) {
      console.log('\n  Extra:');
      for (const [k, v] of Object.entries(extra)) {
        console.log(`    ${k}: ${v}`);
      }
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// POOL LOADING
// ═══════════════════════════════════════════════════════════════════════════════

function loadCachedPools(): CachedPool[] {
  if (!existsSync(POOLS_CACHE)) {
    console.log('❌ No pool cache found. Run: npx tsx src/cache-pools.ts --build');
    return [];
  }
  return JSON.parse(readFileSync(POOLS_CACHE, 'utf8'));
}

function loadMetadataCache(): Map<string, CachedMetadata> {
  if (!existsSync(META_CACHE)) return new Map();
  try {
    const data = JSON.parse(readFileSync(META_CACHE, 'utf8')) as CachedMetadata[];
    return new Map(data.map(m => [m.address.toLowerCase(), m]));
  } catch {
    return new Map();
  }
}

function saveMetadataCache(cache: Map<string, CachedMetadata>): void {
  ensureCacheDir();
  writeFileSync(META_CACHE, JSON.stringify(Array.from(cache.values()), null, 2));
}

// ═══════════════════════════════════════════════════════════════════════════════
// METADATA RESOLUTION
// ═══════════════════════════════════════════════════════════════════════════════

const ERC20_ABI = [
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
] as const;

async function resolvePoolMetadata(
  client: PublicClient,
  pools: CachedPool[],
  metaCache: Map<string, CachedMetadata>,
  rpc: string
): Promise<PoolMeta[]> {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('RESOLVING POOL METADATA');
  console.log('═══════════════════════════════════════════════════════════════');
  
  const results: PoolMeta[] = [];
  let cached = 0;
  let classified = 0;
  let failed = 0;
  let skippedQuarantine = 0;
  
  for (const pool of pools) {
    const addr = pool.address.toLowerCase() as Address;
    
    // Skip quarantined pools early (before expensive classification)
    if (isQuarantined(addr)) {
      skippedQuarantine++;
      continue;
    }
    
    // Check cache first
    const cachedMeta = metaCache.get(addr);
    if (cachedMeta) {
      results.push({
        address: addr,
        family: cachedMeta.family,
        token0: cachedMeta.token0 as Address,
        token1: cachedMeta.token1 as Address,
        token0Decimals: cachedMeta.token0Decimals,
        token1Decimals: cachedMeta.token1Decimals,
        fee: cachedMeta.fee,
        stable: cachedMeta.stable,
        dexId: cachedMeta.dexId,
        // Attach liquidity hint (used for refPool selection). Not part of PoolMeta type.
        ...(pool.initialTvl ? ({ liquidityUsd: pool.initialTvl } as any) : {}),
      } as any);
      cached++;
      
      // Cache symbols
      setTokenSymbol(cachedMeta.token0 as Address, pool.baseSymbol);
      setTokenSymbol(cachedMeta.token1 as Address, pool.quoteSymbol);
      continue;
    }
    
    // Classify on-chain
    try {
      const traits = await classifyPool(addr, { rpc, preferCache: true });
      
      // Get token decimals
      const [dec0, dec1] = await Promise.all([
        client.readContract({ address: traits.token0 as Address, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
        client.readContract({ address: traits.token1 as Address, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
      ]);
      
      const meta: PoolMeta = {
        address: addr,
        family: traits.family as PoolFamily,
        token0: traits.token0 as Address,
        token1: traits.token1 as Address,
        token0Decimals: Number(dec0),
        token1Decimals: Number(dec1),
        fee: traits.fee,
        stable: traits.stable,
        dexId: pool.dexId,
      };
      // Attach liquidity hint (used for refPool selection). Not part of PoolMeta type.
      (meta as any).liquidityUsd = pool.initialTvl;
      
      results.push(meta);
      classified++;
      
      // Update cache
      metaCache.set(addr, {
        ...meta,
        cachedAt: Date.now(),
      });
      
      // Cache symbols
      setTokenSymbol(traits.token0 as Address, pool.baseSymbol);
      setTokenSymbol(traits.token1 as Address, pool.quoteSymbol);
      
    } catch (e: any) {
      failed++;
      console.warn(`  [!] ${addr.slice(0, 10)}...: ${e.message?.slice(0, 40)}`);
      // Record classification failure for health tracking
      recordFailure(addr, `Classification: ${e.message?.slice(0, 50)}`, 'unknown');
    }
  }
  
  console.log(`  Cached: ${cached}, Classified: ${classified}, Failed: ${failed}, Quarantined: ${skippedQuarantine}`);
  
  // Save updated cache
  if (classified > 0) {
    saveMetadataCache(metaCache);
    console.log(`  Saved metadata cache (${metaCache.size} entries)`);
  }
  
  return results;
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRICE FETCHING (FAST - derives from pool states + 1 DexScreener call)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Derive token prices from pool states using BFS propagation.
 * Only makes ONE DexScreener call (for WHYPE/stable price).
 * All other prices are derived from reserve ratios.
 */
async function fetchTokenPrices(
  tokens: Set<Address>,
  poolMetas: PoolMeta[],
  states: Map<Address, PoolState>
): Promise<Map<Address, number>> {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('DERIVING TOKEN PRICES (fast mode)');
  console.log('═══════════════════════════════════════════════════════════════');
  
  const prices = new Map<Address, number>();
  
  // Step 1: Set known stablecoin prices
  for (const [addr, price] of Object.entries(STABLECOINS)) {
    prices.set(addr as Address, price);
  }
  console.log(`  Stablecoins: ${Object.keys(STABLECOINS).length}`);
  
  // Step 2: Fetch WHYPE price from DexScreener (only 1 API call)
  try {
    const pairs = await fetchPairsByToken(WHYPE);
    const stablePair = pairs.find(p => {
      const quote = p.quoteToken.address.toLowerCase();
      return STABLECOINS[quote] !== undefined;
    });
    
    if (stablePair) {
      const whypePrice = getPairPriceUsd(stablePair);
      if (whypePrice) {
        prices.set(WHYPE as Address, whypePrice);
        console.log(`  WHYPE: $${whypePrice.toFixed(4)} (from DexScreener)`);
      }
    }
  } catch (e) {
    console.warn('  Failed to fetch WHYPE price, using fallback');
    // Fallback: try to derive from a WHYPE/stable pool
  }
  
  // Step 3: Build token adjacency graph from pools
  const tokenPools = new Map<Address, { pool: PoolMeta; state: PoolState; otherToken: Address }[]>();
  
  for (const meta of poolMetas) {
    const state = states.get(meta.address);
    if (!state) continue;
    
    const t0 = meta.token0.toLowerCase() as Address;
    const t1 = meta.token1.toLowerCase() as Address;
    
    // Add edge t0 -> t1
    if (!tokenPools.has(t0)) tokenPools.set(t0, []);
    tokenPools.get(t0)!.push({ pool: meta, state, otherToken: t1 });
    
    // Add edge t1 -> t0
    if (!tokenPools.has(t1)) tokenPools.set(t1, []);
    tokenPools.get(t1)!.push({ pool: meta, state, otherToken: t0 });
  }
  
  // Step 4: BFS propagation from known prices
  const queue: Address[] = [...prices.keys()];
  const visited = new Set<Address>(queue);
  let derived = 0;
  
  while (queue.length > 0) {
    const token = queue.shift()!;
    const tokenPrice = prices.get(token);
    if (!tokenPrice) continue;
    
    const neighbors = tokenPools.get(token) ?? [];
    
    for (const { pool, state, otherToken } of neighbors) {
      if (visited.has(otherToken)) continue;
      
      // Derive price from pool state
      const derivedPrice = derivePriceFromPool(token, tokenPrice, otherToken, pool, state);
      if (derivedPrice && derivedPrice > 0 && isFinite(derivedPrice)) {
        prices.set(otherToken, derivedPrice);
        visited.add(otherToken);
        queue.push(otherToken);
        derived++;
      }
    }
  }
  
  console.log(`  Derived: ${derived} prices from pool states`);
  console.log(`  Total: ${prices.size} token prices`);
  
  return prices;
}

/**
 * Derive tokenB price from tokenA price using pool reserves
 */
function derivePriceFromPool(
  tokenA: Address,
  priceA: number,
  tokenB: Address,
  meta: PoolMeta,
  state: PoolState
): number | null {
  const t0 = meta.token0.toLowerCase();
  const t1 = meta.token1.toLowerCase();
  const isToken0 = tokenA.toLowerCase() === t0;
  
  if (state.family === 'univ2' || state.family === 'solidly') {
    const v2State = state as V2PoolState;
    const reserve0 = Number(v2State.reserve0) / Math.pow(10, meta.token0Decimals);
    const reserve1 = Number(v2State.reserve1) / Math.pow(10, meta.token1Decimals);
    
    if (reserve0 === 0 || reserve1 === 0) return null;
    
    // Price of token1 in terms of token0 = reserve0 / reserve1
    if (isToken0) {
      // We know token0 price, derive token1 price
      // price1 = price0 * (reserve0 / reserve1)
      return priceA * (reserve0 / reserve1);
    } else {
      // We know token1 price, derive token0 price
      // price0 = price1 * (reserve1 / reserve0)
      return priceA * (reserve1 / reserve0);
    }
  } else if (state.family === 'univ3' || state.family === 'algebra') {
    // Avoid bigint->Number overflow on sqrtPriceX96 by using a tiny local quote.
    // If 1 tokenA buys X tokenB, then priceB = priceA * (1 / X) in USD terms.
    const decimalsA = isToken0 ? meta.token0Decimals : meta.token1Decimals;
    const decimalsB = isToken0 ? meta.token1Decimals : meta.token0Decimals;
    // Use a small deterministic input to keep intermediate values reasonable.
    const inExp = Math.min(decimalsA, 6);
    const amountInRaw = 10n ** BigInt(inExp);
    const q = quoteExactIn(meta, state, tokenA, amountInRaw);
    if (!q || q.amountOut === 0n) return null;

    // Compute outPerIn = outHuman / inHuman using bigint math:
    // outPerIn = (amountOut / 10^decB) / (amountIn / 10^decA) = amountOut * 10^decA / (amountIn * 10^decB)
    const SCALE = 1_000_000_000_000n; // 1e12 for stable float conversion
    const pow10 = (n: number) => 10n ** BigInt(n);
    const num = q.amountOut * pow10(decimalsA) * SCALE;
    const den = amountInRaw * pow10(decimalsB);
    if (den === 0n) return null;
    const ratioScaled = num / den; // outPerIn * SCALE
    if (ratioScaled <= 0n) return null;

    const outPerIn = parseFloat(ratioScaled.toString()) / 1e12;
    if (!isFinite(outPerIn) || outPerIn <= 0) return null;
    return priceA / outPerIn;
  }
  
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// OUTPUT
// ═══════════════════════════════════════════════════════════════════════════════

function saveCandidates(candidates: ArbCandidate[]): void {
  ensureCacheDir();
  writeFileSync(CANDIDATES_OUTPUT, JSON.stringify(candidates, null, 2));
  console.log(`\n💾 Saved ${candidates.length} candidates to ${CANDIDATES_OUTPUT}`);
}

function loadWhypeRoutePools(): Record<string, WhypeRoutePool> {
  if (!existsSync(WHYPE_ROUTE_POOLS_CACHE)) return {};
  try {
    return JSON.parse(readFileSync(WHYPE_ROUTE_POOLS_CACHE, 'utf8')) as Record<string, WhypeRoutePool>;
  } catch {
    return {};
  }
}

function bpsMulCeil(x: bigint, bps: number): bigint {
  return (x * (10_000n + BigInt(bps)) + 9_999n) / 10_000n;
}

function invertExactInForExactOut(p: { meta: PoolMeta; state: PoolState; tokenIn: Address; tokenOut: Address; amountOutTarget: bigint }): bigint | null {
  const { meta, state, tokenIn, amountOutTarget } = p;
  if (amountOutTarget <= 0n) return 0n;

  let lo = 0n;
  // Start from a realistic baseline instead of 1 wei (important for stable targets like $50 USDT0).
  // Keep exponential doubling as a safety net if 1 WHYPE is still too small for the target.
  let hi = 1_000_000_000_000_000_000n; // 1 WHYPE (18 decimals)
  for (let i = 0; i < 64; i++) {
    const q = quoteExactIn(meta, state, tokenIn, hi);
    if (q && q.amountOut >= amountOutTarget) break;
    hi *= 2n;
  }
  const qHi = quoteExactIn(meta, state, tokenIn, hi);
  if (!qHi || qHi.amountOut < amountOutTarget) return null;

  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2n;
    const q = quoteExactIn(meta, state, tokenIn, mid);
    if (q && q.amountOut >= amountOutTarget) hi = mid;
    else lo = mid + 1n;
  }
  return hi;
}

function printCandidates(candidates: ArbEvalCandidate[], tokenPrices?: Map<Address, number>): void {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`ARBITRAGE OPPORTUNITIES (${candidates.length})`);
  console.log('═══════════════════════════════════════════════════════════════');
  
  if (candidates.length === 0) {
    console.log('  No opportunities found above threshold');
    return;
  }
  
  // Group by notional for display
  const byNotional = new Map<number, ArbEvalCandidate[]>();
  for (const c of candidates) {
    const list = byNotional.get(c.notionalUsd) ?? [];
    list.push(c);
    byNotional.set(c.notionalUsd, list);
  }
  
  // Note: byNotional still uses USD keys internally, but we display in HYPE
  // We need to convert back for lookup
  const whypePriceUsd = tokenPrices?.get(WHYPE as Address) ?? tokenPrices?.get(WHYPE.toLowerCase() as Address);
  for (const notionalHype of NOTIONALS_HYPE) {
    // Convert HYPE to USD for lookup (byNotional uses USD keys)
    const notionalUsd = whypePriceUsd ? notionalHype * whypePriceUsd : notionalHype * 25; // fallback
    const list = byNotional.get(notionalUsd) ?? [];
    if (list.length === 0) continue;
    
    console.log(`\n  ─── ${notionalHype} HYPE Notional ───`);
    for (const c of list.slice(0, 5)) {
      console.log(`  ${formatCandidate(c)}`);
    }
    if (list.length > 5) {
      console.log(`  ... and ${list.length - 5} more`);
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  const timer = new StepTimer();
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const arbContract = (process.env.ARB_CONTRACT || process.env.ARB_CONTRACT_ADDRESS || process.env.SIMPLE_ARBITRAGE_ADDRESS) as Address | undefined;
  if (!arbContract) {
    throw new Error('ARB_CONTRACT required (used as swap recipient when building step-based candidates)');
  }
  
  // HyperEVM chain with multicall3 configured
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    contracts: {
      multicall3: {
        address: '0xcA11bde05977b3631167028862bE2a173976CA11',
      },
    },
  });
  
  const client = createPublicClient({ chain, transport: http(rpc) });
  
  // Parse args
  const doScan = hasFlag('scan');
  const showHealth = hasFlag('health');
  const outputJson = hasFlag('json');
  const verbose = hasFlag('verbose');
  const customNotionals = arg('size')?.split(',').map(Number).filter(n => !isNaN(n));
  const notionalsHype = customNotionals?.length ? customNotionals : NOTIONALS_HYPE;
  // Convert HYPE amounts to wei for evaluation
  const notionalsHypeWei = notionalsHype.map(hype => parseUnits(hype.toString(), 18));
  // Back-compat: accept --min= (bps) and --minProfit= (bps)
  const minProfitArg = arg('min') ?? arg('minProfit');
  const minProfit = minProfitArg ? parseInt(minProfitArg) : MIN_PROFIT_BPS;
  const gasCostUsd = arg('gasCost') ? parseFloat(arg('gasCost')!) : DEFAULT_GAS_COST_USD;
  const maxDistortionBpsArg = arg('maxDistortionBps');
  const maxDistortionBps = maxDistortionBpsArg ? parseInt(maxDistortionBpsArg) : undefined;
  const leg1SlippageBps = arg('leg1SlippageBps') ? parseInt(arg('leg1SlippageBps')!) : SCANNER_CONFIG.leg1SlippageBpsDefault;
  const leg2SlippageBps = arg('leg2SlippageBps') ? parseInt(arg('leg2SlippageBps')!) : SCANNER_CONFIG.leg2SlippageBpsDefault;
  const minProfitUsd = arg('minProfitUsd') ? parseFloat(arg('minProfitUsd')!) : SCANNER_CONFIG.minProfitUsdDefault;
  
  // Initialize health tracking
  initHealthTracking(HEALTH_CACHE);
  
  if (showHealth) {
    console.log('═══════════════════════════════════════════════════════════════');
    console.log('POOL HEALTH STATUS');
    console.log('═══════════════════════════════════════════════════════════════');
    
    const stats = getHealthStats();
    console.log(`\n  Total tracked: ${stats.totalPools}`);
    console.log(`  Healthy: ${stats.healthyPools}`);
    console.log(`  Quarantined: ${stats.quarantinedPools}`);
    console.log(`  Unhealthy (>50% fail): ${stats.unhealthyPools}`);
    console.log(`  Avg fail rate: ${(stats.avgFailRate * 100).toFixed(1)}%`);
    
    const quarantined = getQuarantinedPools();
    if (quarantined.length > 0) {
      console.log('\n  Quarantined pools:');
      for (const r of quarantined) {
        console.log(`    ${formatHealthRecord(r)}`);
      }
    }
    
    process.exit(0);
  }
  
  if (!doScan) {
    console.log(`
Arbitrage Scanner v2

Usage:
  npx tsx src/scan-arb-v2.ts --scan                        # Scan + save candidates.json
  npx tsx src/scan-arb-v2.ts --scan --json                 # Quiet mode (JSON only)
  npx tsx src/scan-arb-v2.ts --scan --size=50,100,250      # Custom notional sizes
  npx tsx src/scan-arb-v2.ts --scan --min=10               # Minimum profit (bps)
  npx tsx src/scan-arb-v2.ts --scan --gasCost=0.005        # Custom gas cost (USD)
  npx tsx src/scan-arb-v2.ts --health                      # Show pool health status

First time setup:
  1. Build pool cache:  npx tsx src/cache-pools.ts --build
  2. Run scanner:       npx tsx src/scan-arb-v2.ts --scan
  3. Execute best:      npx tsx src/arb-execute.ts --from-scanner

Features:
  - Batched multicall state reads (low CU usage)
  - Canonical pair indexing
  - At-size quote evaluation
  - Auto-saves candidates.json for executor
  - Pool health tracking and quarantine
`);
    process.exit(0);
  }
  
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('ARBITRAGE SCANNER v2');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`Notionals: ${notionalsHype.map(h => `${h} HYPE`).join(', ')}`);
  console.log(`Min profit: ${minProfit} bps`);
  console.log(`Gas cost (USD): ${gasCostUsd}`);
  
  // Step 1: Load cached pools
  const tLoadPools = timer.start();
  const cachedPools = loadCachedPools();
  if (cachedPools.length === 0) {
    timer.end('loadCachedPools', tLoadPools);
    timer.summary({ reason: 'No pool cache found' });
    process.exit(1);
  }
  timer.end('loadCachedPools', tLoadPools);
  console.log(`\nLoaded ${cachedPools.length} pools from cache`);
  
  // Step 2: Resolve metadata (quarantined pools are already filtered inside)
  const tMeta = timer.start();
  const metaCache = loadMetadataCache();
  const poolMetas = await resolvePoolMetadata(client, cachedPools, metaCache, rpc);
  timer.end('resolvePoolMetadata', tMeta);
  
  // Step 3: Batch read states
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('READING POOL STATES (BATCHED)');
  console.log('═══════════════════════════════════════════════════════════════');
  
  const estimatedCU = estimateBatchCU(poolMetas.length);
  console.log(`  Pools: ${poolMetas.length}, Estimated CU: ~${estimatedCU}`);
  
  const tState = timer.start();
  const { states, failed, timestamp } = await readPoolStatesBatch(client, poolMetas);
  const readTime = timer.end('readPoolStatesBatch', tState);
  
  // Record health for successful and failed pools
  const tHealth = timer.start();
  for (const meta of poolMetas) {
    if (states.has(meta.address)) {
      recordSuccess(meta.address, meta.family);
    }
  }
  for (const addr of failed) {
    const meta = poolMetas.find((p: PoolMeta) => p.address === addr);
    recordFailure(addr, 'State read failed', meta?.family);
  }
  timer.end('recordHealth', tHealth);
  
  console.log(`  Success: ${states.size}, Failed: ${failed.length}, Time: ${readTime}ms`);
  
  
  // Step 4: Build pair index
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('BUILDING PAIR INDEX');
  console.log('═══════════════════════════════════════════════════════════════');
  
  const tPairIndex = timer.start();
  const pairIndex = buildPairIndex(poolMetas, states);
  const arbPairs = getArbitrageablePairs(pairIndex);
  timer.end('buildPairIndex', tPairIndex);
  
  console.log(`  Total pairs: ${pairIndex.size}`);
  console.log(`  Arbitrageable (2+ pools): ${arbPairs.length}`);

  // Step 4.5: Choose reference pool per pair (persisted for Loop B)
  const tRef = timer.start();
  const statesLower = new Map<string, PoolState>();
  for (const [addr, st] of states.entries()) statesLower.set((addr as string).toLowerCase(), st);

  const refPoolByPair = new Map<string, Address>();
  for (const g of arbPairs) {
    try {
      const ref = chooseRefPool(g.pools.map(p => p.meta), statesLower as any);
      refPoolByPair.set(g.key, ref);
    } catch {}
  }
  ensureCacheDir();
  writeFileSync(PAIR_REF_POOL_OUTPUT, JSON.stringify(Object.fromEntries(refPoolByPair.entries()), null, 2));
  timer.end('chooseRefPool', tRef);
  
  // Step 5: Fetch token prices
  const tPrices = timer.start();
  const allTokens = new Set<Address>();
  for (const group of arbPairs) {
    allTokens.add(group.tokenA);
    allTokens.add(group.tokenB);
  }
  
  const tokenPrices = await fetchTokenPrices(allTokens, poolMetas, states);
  timer.end('fetchTokenPrices', tPrices);

  // Diagnostic: how many pair-groups would be skipped due to missing tokenA price?
  {
    let missingTokenAPrice = 0;
    for (const g of arbPairs) {
      const p = tokenPrices.get(g.tokenA.toLowerCase() as Address) ?? tokenPrices.get(g.tokenA);
      if (!p || p <= 0) missingTokenAPrice++;
    }
    if (missingTokenAPrice > 0) {
      console.log(`\n[DIAG] missing tokenA price for ${missingTokenAPrice}/${arbPairs.length} arbitrageable pair-groups`);
    }
  }
  
  // Step 6: Evaluate opportunities
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('EVALUATING OPPORTUNITIES');
  console.log('═══════════════════════════════════════════════════════════════');
  
  // Convert HYPE notionals to USD for evaluation (one-time conversion using WHYPE price)
  const whypePriceUsd = tokenPrices.get(WHYPE as Address) ?? tokenPrices.get(WHYPE.toLowerCase() as Address);
  if (!whypePriceUsd || whypePriceUsd <= 0) {
    throw new Error('WHYPE price not available - cannot convert HYPE notionals to USD for evaluation');
  }
  const notionalsUsd = notionalsHype.map(hype => hype * whypePriceUsd);
  
  const tEval = timer.start();
  const rawCandidates = evaluateAllPairs(arbPairs, tokenPrices, notionalsUsd, gasCostUsd, minProfit, verbose);
  const evalTime = timer.end('evaluateAllPairs', tEval);
  
  console.log(`  Raw candidates: ${rawCandidates.length}, Time: ${evalTime}ms`);
  
  // Step 7: Rank and filter
  const tRank = timer.start();
  const deduped = deduplicateCandidates(rawCandidates);
  const ranked = rankCandidates(deduped, {
    minProfitBps: minProfit,
    limit: 100,
    sortBy: 'profit_bps',
  });
  timer.end('rankCandidates', tRank);
  
  console.log(`  After dedup: ${deduped.length}`);
  console.log(`  After filter (>=${minProfit} bps): ${ranked.length}`);
  if (ranked.length === 0) {
    console.log('\n[DIAG] zero ranked candidates');
    console.log(`  notionalsHype=${JSON.stringify(notionalsHype)}`);
    console.log(`  minProfitBps=${minProfit}`);
    console.log(`  tokenPrices.size=${tokenPrices.size} (expect >= stablecoins + WHYPE)`);
    console.log(`  whypePriceUsd=${tokenPrices.get(WHYPE as Address) ?? tokenPrices.get(WHYPE.toLowerCase() as Address) ?? 'missing'}`);
  }

  // Step 7.5: Enrich to execution-ready candidates.json schema
  const tEnrich = timer.start();
  const metaByPool = new Map<string, PoolMeta>();
  for (const m of poolMetas) metaByPool.set(m.address.toLowerCase(), m);

  const getTokenDecimalsFromMeta = (token: Address, meta: PoolMeta): number => {
    if (token.toLowerCase() === meta.token0.toLowerCase()) return meta.token0Decimals;
    if (token.toLowerCase() === meta.token1.toLowerCase()) return meta.token1Decimals;
    return 18;
  };

  const enriched: ArbCandidate[] = [];
  const whypeRoutes = loadWhypeRoutePools();
  let enrichSkippedMissingMeta = 0;
  let enrichSkippedMissingState = 0;
  let enrichSkippedQuote1 = 0;
  let enrichSkippedQuote2 = 0;
  let enrichSkippedMissingWhypeRoute = 0;
  let enrichSkippedFundingInvert = 0;
  let enrichSkippedDistortion = 0;
  for (const c of ranked) {
    const buyMeta = metaByPool.get(c.buy.pool.toLowerCase());
    const sellMeta = metaByPool.get(c.sell.pool.toLowerCase());
    const refPool = refPoolByPair.get(c.pairKey) ?? (c.buy.pool as Address);
    const refMeta = metaByPool.get(refPool.toLowerCase());

    if (!buyMeta || !sellMeta) {
      enrichSkippedMissingMeta++;
      continue;
    }
    const buyState = states.get(buyMeta.address) ?? states.get(buyMeta.address.toLowerCase() as Address);
    const sellState = states.get(sellMeta.address) ?? states.get(sellMeta.address.toLowerCase() as Address);
    const refState = refMeta ? (states.get(refMeta.address) ?? states.get(refMeta.address.toLowerCase() as Address)) : undefined;
    if (!buyState || !sellState) {
      enrichSkippedMissingState++;
      continue;
    }

    const amountInTokenIn = BigInt(c.amountIn);
    const q1 = quoteExactIn(buyMeta, buyState, c.buy.tokenIn, amountInTokenIn);
    if (!q1 || q1.amountOut === 0n) {
      enrichSkippedQuote1++;
      continue;
    }
    const expectedMidOut = q1.amountOut;
    const q2 = quoteExactIn(sellMeta, sellState, c.sell.tokenIn, expectedMidOut);
    if (!q2 || q2.amountOut === 0n) {
      enrichSkippedQuote2++;
      continue;
    }
    const expectedFinalOut = q2.amountOut;

    // Distortion proxy vs ref pool at same size (effectivePrice at size)
    let postTradeDeviationBps: number | undefined = undefined;
    if (refMeta && refState) {
      const qRef = quoteExactIn(refMeta, refState, c.buy.tokenIn, amountInTokenIn);
      if (qRef && qRef.effectivePrice > 0) {
        postTradeDeviationBps = Math.abs(q1.effectivePrice - qRef.effectivePrice) / qRef.effectivePrice * 10_000;
      }
    }
    // Distortion guard is opt-in: only filter if user explicitly passed --maxDistortionBps
    if (maxDistortionBps !== undefined && postTradeDeviationBps !== undefined && postTradeDeviationBps > maxDistortionBps) {
      enrichSkippedDistortion++;
      continue;
    }

    const deadline = Math.floor(Date.now() / 1000) + SCANNER_CONFIG.loopADeadlineSec;
    const deadlineBig = BigInt(deadline);

    const leg1MinOut = bpsMulFloor(expectedMidOut, leg1SlippageBps);
    const leg2MinOut = bpsMulFloor(expectedFinalOut, leg2SlippageBps);

    const buyRouter = inferRouterForDex(c.buy.dexId, buyMeta.family) ?? ('0x0000000000000000000000000000000000000000' as Address);
    const sellRouter = inferRouterForDex(c.sell.dexId, sellMeta.family) ?? ('0x0000000000000000000000000000000000000000' as Address);

    const encodeSwapStep = async (p: {
      profileKey: string;
      pool: Address;
      meta: PoolMeta;
      tokenIn: Address;
      tokenOut: Address;
      amountIn: bigint;
      minOut: bigint;
    }): Promise<ArbStep> => {
      if (!USE_ADAPTER_ENCODING) {
        throw new Error('manual_encoding_disabled: set USE_ADAPTER_ENCODING=true (default) to use adapter parity');
      }
      const enc = await buildSwapCallFromProfile({
        profileKey: p.profileKey,
        pool: p.pool,
        tokenIn: p.tokenIn,
        tokenOut: p.tokenOut,
        amountIn: p.amountIn,
        minOut: p.minOut,
        recipient: arbContract,
        deadline: deadlineBig,
        publicClient: client,
        fee: p.meta.fee,
        stable: p.meta.stable,
      });
      return { target: enc.to, value: enc.value.toString(), data: enc.data };
    };

    const steps: ArbStep[] = [];
    const planLegs: SwapLegPlan[] = [];

    // Funding: HYPE->WHYPE is done in contract. If buy.tokenIn != WHYPE, swap WHYPE -> tokenIn first.
    let amountHypeIn: bigint;
    const buyTokenIn = c.buy.tokenIn.toLowerCase();
    if (buyTokenIn === WHYPE) {
      amountHypeIn = amountInTokenIn;
    } else {
      const route = whypeRoutes[buyTokenIn];
      if (!route) {
        enrichSkippedMissingWhypeRoute++;
        continue;
      }
      const fundMeta = metaByPool.get(route.pool.toLowerCase());
      const fundState = fundMeta ? (states.get(fundMeta.address) ?? states.get(fundMeta.address.toLowerCase() as Address)) : undefined;
      if (!fundMeta || !fundState) {
        enrichSkippedMissingState++;
        continue;
      }

      const needed = invertExactInForExactOut({
        meta: fundMeta,
        state: fundState,
        tokenIn: WHYPE as Address,
        tokenOut: c.buy.tokenIn,
        amountOutTarget: amountInTokenIn,
      });
      if (needed === null) {
        enrichSkippedFundingInvert++;
        continue;
      }
      // Add a small buffer on the required WHYPE-in for funding leg
      amountHypeIn = bpsMulCeil(needed, 10); // +10bps

      const fundKey = inferProfileKeyForDex(fundMeta.dexId ?? '', fundMeta.family);
      if (!fundKey) {
        enrichSkippedMissingMeta++;
        continue;
      }
      steps.push(
        await encodeSwapStep({
          profileKey: fundKey,
          pool: fundMeta.address,
          meta: fundMeta,
          tokenIn: WHYPE as Address,
          tokenOut: c.buy.tokenIn,
          amountIn: amountHypeIn,
          minOut: amountInTokenIn,
        })
      );
      planLegs.push({
        kind: 'fund',
        pool: fundMeta.address,
        profileKey: fundKey,
        tokenIn: WHYPE as Address,
        tokenOut: c.buy.tokenIn,
        fee: fundMeta.fee,
        stable: fundMeta.stable,
      });
    }

    // Core 2-leg arb steps
    const buyKey = inferProfileKeyForDex(buyMeta.dexId ?? c.buy.dexId, buyMeta.family);
    const sellKey = inferProfileKeyForDex(sellMeta.dexId ?? c.sell.dexId, sellMeta.family);
    if (!buyKey || !sellKey) {
      enrichSkippedMissingMeta++;
      continue;
    }

    steps.push(
      await encodeSwapStep({
        profileKey: buyKey,
        pool: buyMeta.address,
        meta: buyMeta,
        tokenIn: c.buy.tokenIn,
        tokenOut: c.buy.tokenOut,
        amountIn: amountInTokenIn,
        minOut: leg1MinOut,
      })
    );
    planLegs.push({
      kind: 'arb1',
      pool: buyMeta.address,
      profileKey: buyKey,
      tokenIn: c.buy.tokenIn,
      tokenOut: c.buy.tokenOut,
      fee: buyMeta.fee,
      stable: buyMeta.stable,
    });

    steps.push(
      await encodeSwapStep({
        profileKey: sellKey,
        pool: sellMeta.address,
        meta: sellMeta,
        tokenIn: c.sell.tokenIn,
        tokenOut: c.sell.tokenOut,
        amountIn: leg1MinOut, // ensure step2 cannot request more than step1 guarantees
        minOut: leg2MinOut,
      })
    );
    planLegs.push({
      kind: 'arb2',
      pool: sellMeta.address,
      profileKey: sellKey,
      tokenIn: c.sell.tokenIn,
      tokenOut: c.sell.tokenOut,
      fee: sellMeta.fee,
      stable: sellMeta.stable,
    });

    // Settlement: if profit token != WHYPE, swap to WHYPE at end.
    const profitToken = c.sell.tokenOut.toLowerCase();
    let minHypeOut: bigint = leg2MinOut; // Default if no settlement needed
    if (profitToken !== WHYPE) {
      const route = whypeRoutes[profitToken];
      if (!route) {
        enrichSkippedMissingWhypeRoute++;
        continue;
      }
      const settleMeta = metaByPool.get(route.pool.toLowerCase());
      const settleState = settleMeta ? (states.get(settleMeta.address) ?? states.get(settleMeta.address.toLowerCase() as Address)) : undefined;
      if (!settleMeta || !settleState) {
        enrichSkippedMissingState++;
        continue;
      }
      const qSettle = quoteExactIn(settleMeta, settleState, c.sell.tokenOut, leg2MinOut);
      if (!qSettle || qSettle.amountOut === 0n) {
        enrichSkippedQuote2++;
        continue;
      }
      minHypeOut = bpsMulFloor(qSettle.amountOut, leg2SlippageBps);

      const settleKey = inferProfileKeyForDex(settleMeta.dexId ?? '', settleMeta.family);
      if (!settleKey) {
        enrichSkippedMissingMeta++;
        continue;
      }
      steps.push(
        await encodeSwapStep({
          profileKey: settleKey,
          pool: settleMeta.address,
          meta: settleMeta,
          tokenIn: c.sell.tokenOut,
          tokenOut: WHYPE as Address,
          amountIn: leg2MinOut,
          minOut: minHypeOut,
        })
      );
      planLegs.push({
        kind: 'settle',
        pool: settleMeta.address,
        profileKey: settleKey,
        tokenIn: c.sell.tokenOut,
        tokenOut: WHYPE as Address,
        fee: settleMeta.fee,
        stable: settleMeta.stable,
      });
    }

    // Calculate final WHYPE output
    let finalWhypeOut: bigint;
    if (profitToken === WHYPE) {
      finalWhypeOut = leg2MinOut;
    } else {
      // Settlement leg was added, use its minOut
      const settleLeg = planLegs[planLegs.length - 1];
      if (settleLeg.kind === 'settle' && settleLeg.tokenOut.toLowerCase() === WHYPE) {
        // Find the settle step's minOut
        const settleStep = steps[steps.length - 1];
        // We need to decode it or track it - for now, use leg2MinOut as proxy
        // Actually, we calculated minHypeOut earlier
        finalWhypeOut = minHypeOut;
      } else {
        throw new Error('expected settle leg to WHYPE but not found');
      }
    }
    
    // minHypeProfit: calculate directly in HYPE wei
    // Profit in HYPE = (finalHypeOut - amountHypeIn)
    // Use a conservative estimate: take 50% of estimated profit as minimum
    const estimatedProfitHype = finalWhypeOut > amountHypeIn ? finalWhypeOut - amountHypeIn : 0n;
    const minProfitHypeWei = whypePriceUsd > 0 
      ? parseUnits((minProfitUsd / whypePriceUsd).toString(), 18)
      : 0n;
    const minHypeProfit = estimatedProfitHype > minProfitHypeWei 
      ? (estimatedProfitHype * 50n) / 100n  // 50% of estimated profit
      : minProfitHypeWei;

    enriched.push({
      ts: c.ts,
      mode: 'loopA_proactive',
      pairKey: c.pairKey,
      refPool,
      amountHypeIn: amountHypeIn.toString(),
      minHypeProfit: minHypeProfit.toString(),
      deadline,
      steps,
      plan: {
        legs: planLegs,
      },
      netProfitBps: c.netProfitBps,
      netProfitUsd: c.netProfitUsd,
      gasUsd: c.gasUsd,
      notes: [
        ...(postTradeDeviationBps !== undefined ? [`postTradeDeviationBps=${postTradeDeviationBps.toFixed(2)}`] : []),
      ],
    });
  }
  timer.end('enrichCandidates', tEnrich);
  console.log(
    `  Enriched candidates: ${enriched.length} (dropped: meta=${enrichSkippedMissingMeta}, state=${enrichSkippedMissingState}, q1=${enrichSkippedQuote1}, q2=${enrichSkippedQuote2}, whypeRoute=${enrichSkippedMissingWhypeRoute}, invert=${enrichSkippedFundingInvert}${maxDistortionBps !== undefined ? `, distortion=${enrichSkippedDistortion}` : ''})`
  );
  
  // Step 8: Output
  const tOut = timer.start();
  // Always save candidates to JSON (for arb-execute --from-scanner)
  saveCandidates(enriched);
  
  // Print to console unless --json flag is set (quiet mode)
  if (!outputJson) {
    printCandidates(ranked, tokenPrices);
  }
  timer.end('output', tOut);
  
  // Summary
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('SCAN COMPLETE');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`  Pools scanned: ${poolMetas.length}`);
  console.log(`  States fetched: ${states.size}`);
  console.log(`  Pairs evaluated: ${arbPairs.length}`);
  console.log(`  Opportunities: ${ranked.length}`);
  console.log(`  Estimated CU used: ~${estimatedCU}`);
  
  // Health summary
  const healthStats = getHealthStats();
  if (healthStats.quarantinedPools > 0 || failed.length > 0) {
    console.log(`\n  Health: ${healthStats.quarantinedPools} quarantined, ${failed.length} failed this scan`);
    console.log(`  Run --health to see details`);
  }

  timer.summary({
    poolsCached: cachedPools.length,
    poolsScanned: poolMetas.length,
    statesOk: states.size,
    statesFailed: failed.length,
    pairs: pairIndex.size,
    arbPairs: arbPairs.length,
    candidates: ranked.length,
    estimatedCU,
  });
}

main().catch(e => {
  console.error(e);
  process.exit(1);
});

