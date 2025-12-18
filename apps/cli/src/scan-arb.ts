#!/usr/bin/env tsx

/**
 * Arbitrage Scanner CLI
 * 
 * Discovers pools from DexScreener, fetches on-chain state,
 * computes local quotes, and detects arbitrage opportunities.
 * 
 * Usage:
 *   npx tsx src/scan-arb.ts --discover                    # Discover pools from DexScreener
 *   npx tsx src/scan-arb.ts --scan                        # Scan for opportunities
 *   npx tsx src/scan-arb.ts --scan --token=KNTQ           # Scan specific token
 *   npx tsx src/scan-arb.ts --verify --pool1=0x... --pool2=0x...  # Verify specific opportunity
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { 
  createPublicClient, http, defineChain, formatUnits, parseUnits,
  type Address, type PublicClient
} from 'viem';
import {
  fetchPairsByToken,
  fetchPairsByAddresses,
  getPairPriceUsd,
  getPairTvlUsd,
  getPairVol24hUsd,
  classifyPool,
  getPoolMetadata,
  setPoolMetadata,
  getProfileByKey,
  ROUTER_PROFILES,
  type DexScreenerPair,
  type PoolDiscoveryFilter,
} from '@amm-arb-bot/core';

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

const CACHE_FILE = resolve(__dirname, '../../../.cache/discovered-pools.json');

const DEFAULT_FILTER: PoolDiscoveryFilter = {
  minTvlUsd: 10_000,      // $10k minimum TVL
  minVol24hUsd: 5_000,    // $5k minimum 24h volume
};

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

// Pool state ABIs
const V2_POOL_ABI = [
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'getReserves', type: 'function', stateMutability: 'view', inputs: [], outputs: [
    { name: 'reserve0', type: 'uint112' },
    { name: 'reserve1', type: 'uint112' },
    { name: 'blockTimestampLast', type: 'uint32' },
  ]},
] as const;

const V3_POOL_ABI = [
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  { name: 'slot0', type: 'function', stateMutability: 'view', inputs: [], outputs: [
    { name: 'sqrtPriceX96', type: 'uint160' },
    { name: 'tick', type: 'int24' },
    { name: 'observationIndex', type: 'uint16' },
    { name: 'observationCardinality', type: 'uint16' },
    { name: 'observationCardinalityNext', type: 'uint16' },
    { name: 'feeProtocol', type: 'uint8' },
    { name: 'unlocked', type: 'bool' },
  ]},
  { name: 'liquidity', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
] as const;

const ALGEBRA_POOL_ABI = [
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'globalState', type: 'function', stateMutability: 'view', inputs: [], outputs: [
    { name: 'price', type: 'uint160' },
    { name: 'tick', type: 'int24' },
    { name: 'lastFee', type: 'uint16' },
    { name: 'pluginConfig', type: 'uint8' },
    { name: 'communityFee', type: 'uint16' },
    { name: 'unlocked', type: 'bool' },
  ]},
  { name: 'liquidity', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint128' }] },
] as const;

const ERC20_ABI = [
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
] as const;

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

interface PoolMetadata {
  address: Address;
  token0: Address;
  token1: Address;
  token0Symbol: string;
  token1Symbol: string;
  token0Decimals: number;
  token1Decimals: number;
  family: 'univ2' | 'univ3' | 'algebra' | 'solidly';
  fee?: number;           // For V3/Algebra (in raw units, e.g., 500 = 0.05%)
  stable?: boolean;       // For Solidly
  dexId?: string;
  tvlUsd: number;
  vol24hUsd: number;
  priceUsd?: number;
}

interface PoolState {
  address: Address;
  family: 'univ2' | 'univ3' | 'algebra' | 'solidly';
  // V2 state
  reserve0?: bigint;
  reserve1?: bigint;
  // V3/Algebra state
  sqrtPriceX96?: bigint;
  tick?: number;
  liquidity?: bigint;
  fee?: number;
  timestamp: number;
}

interface LocalQuote {
  pool: Address;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOut: bigint;
  priceImpactBps: number;
  effectivePrice: number;  // tokenOut/tokenIn human-readable
}

interface ArbOpportunity {
  baseToken: Address;
  baseSymbol: string;
  buyPool: Address;
  buyDex: string;
  buyPrice: number;
  sellPool: Address;
  sellDex: string;
  sellPrice: number;
  spreadBps: number;
  netProfitBps: number;
  estimatedProfitUsd: number;
  confidence: 'high' | 'medium' | 'low';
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

// ═══════════════════════════════════════════════════════════════════════════════
// POOL DISCOVERY (Cached or DexScreener)
// ═══════════════════════════════════════════════════════════════════════════════

function loadCachedPools(): CachedPool[] | null {
  if (!existsSync(CACHE_FILE)) return null;
  try {
    const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    return data;
  } catch {
    return null;
  }
}

async function getPools(useCache: boolean): Promise<DexScreenerPair[]> {
  // Try cache first if requested
  if (useCache) {
    const cached = loadCachedPools();
    if (cached && cached.length > 0) {
      console.log('\n═══════════════════════════════════════════════════════════════');
      console.log('LOADING CACHED POOLS');
      console.log('═══════════════════════════════════════════════════════════════');
      
      const age = Date.now() - cached[0].discoveredAt;
      const hours = Math.floor(age / (1000 * 60 * 60));
      const minutes = Math.floor((age % (1000 * 60 * 60)) / (1000 * 60));
      
      console.log(`Cached pools: ${cached.length}`);
      console.log(`Cache age: ${hours}h ${minutes}m`);
      
      // For now, just convert cached data to DexScreener format with stale prices
      // Real prices would require individual API calls which is too slow
      console.log(`Using cached metadata (prices may be stale)`);
      
      const pairs: DexScreenerPair[] = cached.map(c => ({
        chainId: 'hyperevm',
        dexId: c.dexId,
        pairAddress: c.address,
        baseToken: {
          address: c.baseToken,
          symbol: c.baseSymbol,
        },
        quoteToken: {
          address: c.quoteToken,
          symbol: c.quoteSymbol,
        },
        liquidity: {
          usd: c.initialTvl,
        },
        volume: {
          h24: c.initialVol24h,
        },
        // Note: priceUsd would be stale, but we fetch on-chain state anyway
      }) as DexScreenerPair);
      
      return pairs;
    }
    
    console.log('\n⚠️  No cache found. Run: npx tsx src/cache-pools.ts --build');
    console.log('   Falling back to live discovery...\n');
  }
  
  // Fallback to live discovery (not recommended, use cache-pools.ts instead)
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('LIVE POOL DISCOVERY (NOT CACHED)');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log('⚠️  Warning: This is slow. Use cache-pools.ts --build instead.');
  
  return [];
}

// ═══════════════════════════════════════════════════════════════════════════════
// POOL METADATA FETCH (One-time, cached)
// ═══════════════════════════════════════════════════════════════════════════════

async function fetchPoolMetadata(
  publicClient: PublicClient,
  pairs: DexScreenerPair[],
  rpc: string
): Promise<PoolMetadata[]> {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('FETCHING POOL METADATA');
  console.log('═══════════════════════════════════════════════════════════════');
  
  const results: PoolMetadata[] = [];
  
  for (const pair of pairs) {
    const poolAddr = pair.pairAddress.toLowerCase() as Address;
    
    try {
      // Check cache first
      const cached = getPoolMetadata(poolAddr);
      
      let token0: Address;
      let token1: Address;
      let family: 'univ2' | 'univ3' | 'algebra' | 'solidly';
      let fee: number | undefined;
      let stable: boolean | undefined;
      
      if (cached) {
        token0 = cached.token0 as Address;
        token1 = cached.token1 as Address;
        fee = cached.fee;
        stable = cached.stable;
        // Determine family from cached data
        family = cached.stable !== undefined ? 'solidly' :
                 cached.tickSpacing !== undefined ? 'algebra' :
                 cached.fee !== undefined ? 'univ3' : 'univ2';
        console.log(`  [CACHE] ${poolAddr.slice(0, 10)}...`);
      } else {
        // Classify pool on-chain
        console.log(`  [RPC] Classifying ${poolAddr.slice(0, 10)}...`);
        const traits = await classifyPool(poolAddr, { rpc, preferCache: true });
        
        token0 = traits.token0 as Address;
        token1 = traits.token1 as Address;
        family = traits.family as 'univ2' | 'univ3' | 'algebra' | 'solidly';
        fee = traits.fee;
        stable = traits.stable;
        
        // Cache for next time
        setPoolMetadata(poolAddr, {
          token0,
          token1,
          fee,
          tickSpacing: traits.tickSpacing,
          stable,
        });
      }
      
      // Get token info
      const [token0Dec, token0Sym, token1Dec, token1Sym] = await Promise.all([
        publicClient.readContract({ address: token0, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
        publicClient.readContract({ address: token0, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => '???'),
        publicClient.readContract({ address: token1, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
        publicClient.readContract({ address: token1, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => '???'),
      ]);
      
      results.push({
        address: poolAddr,
        token0,
        token1,
        token0Symbol: token0Sym as string,
        token1Symbol: token1Sym as string,
        token0Decimals: Number(token0Dec),
        token1Decimals: Number(token1Dec),
        family,
        fee,
        stable,
        dexId: pair.dexId,
        tvlUsd: getPairTvlUsd(pair),
        vol24hUsd: getPairVol24hUsd(pair),
        priceUsd: getPairPriceUsd(pair) ?? undefined,
      });
      
    } catch (e: any) {
      console.warn(`  [ERROR] ${poolAddr.slice(0, 10)}...: ${e.message?.slice(0, 50)}`);
    }
  }
  
  console.log(`\nFetched metadata for ${results.length}/${pairs.length} pools`);
  
  return results;
}

// ═══════════════════════════════════════════════════════════════════════════════
// POOL STATE FETCH (Per-scan, uses RPC)
// ═══════════════════════════════════════════════════════════════════════════════

async function fetchPoolStates(
  publicClient: PublicClient,
  pools: PoolMetadata[]
): Promise<PoolState[]> {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('FETCHING POOL STATES (ON-CHAIN)');
  console.log('═══════════════════════════════════════════════════════════════');
  
  const results: PoolState[] = [];
  const timestamp = Date.now();
  
  // Try to fetch state for each pool, auto-detecting type if needed
  for (const pool of pools) {
    const state = await fetchPoolState(publicClient, pool, timestamp);
    if (state) {
      results.push(state);
    }
  }
  
  console.log(`Fetched state for ${results.length}/${pools.length} pools`);
  
  return results;
}

/**
 * Fetch state for a single pool, trying different ABIs if needed
 */
async function fetchPoolState(
  publicClient: PublicClient,
  pool: PoolMetadata,
  timestamp: number
): Promise<PoolState | null> {
  // Try slot0 first (V3-like pools)
  try {
    const [slot0, liquidity] = await Promise.all([
      publicClient.readContract({ address: pool.address, abi: V3_POOL_ABI, functionName: 'slot0' }),
      publicClient.readContract({ address: pool.address, abi: V3_POOL_ABI, functionName: 'liquidity' }),
    ]);
    
    return {
      address: pool.address,
      family: 'univ3',
      sqrtPriceX96: slot0[0],
      tick: slot0[1],
      liquidity,
      fee: pool.fee ?? 3000,
      timestamp,
    };
  } catch {
    // Not V3 with slot0
  }
  
  // Try globalState (Algebra-like pools)
  try {
    const [globalState, liquidity] = await Promise.all([
      publicClient.readContract({ address: pool.address, abi: ALGEBRA_POOL_ABI, functionName: 'globalState' }),
      publicClient.readContract({ address: pool.address, abi: ALGEBRA_POOL_ABI, functionName: 'liquidity' }),
    ]);
    
    return {
      address: pool.address,
      family: 'algebra',
      sqrtPriceX96: globalState[0],
      tick: globalState[1],
      liquidity,
      fee: globalState[2],
      timestamp,
    };
  } catch {
    // Not Algebra with globalState
  }
  
  // Try getReserves (V2-like pools)
  try {
    const reserves = await publicClient.readContract({
      address: pool.address,
      abi: V2_POOL_ABI,
      functionName: 'getReserves',
    });
    
    return {
      address: pool.address,
      family: pool.stable ? 'solidly' : 'univ2',
      reserve0: reserves[0],
      reserve1: reserves[1],
      fee: pool.fee ?? (pool.stable ? 20 : 30),
      timestamp,
    };
  } catch {
    // Not V2 either
  }
  
  // All attempts failed
  console.warn(`  [?] ${pool.address.slice(0, 10)}... (${pool.dexId}): state fetch failed`);
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// LOCAL QUOTE COMPUTATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Compute V2 quote locally (constant product AMM)
 * amountOut = (amountIn * fee * reserveOut) / (reserveIn * 10000 + amountIn * fee)
 * where fee = 10000 - feeRate (e.g., 9970 for 0.3% fee)
 */
function computeV2Quote(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeRate: number // in basis points (e.g., 30 = 0.3%)
): bigint {
  if (amountIn === 0n || reserveIn === 0n || reserveOut === 0n) return 0n;
  
  const feeFactor = BigInt(10000 - feeRate);
  const numerator = amountIn * feeFactor * reserveOut;
  const denominator = reserveIn * 10000n + amountIn * feeFactor;
  
  return numerator / denominator;
}

/**
 * Compute V3/Algebra quote locally (from sqrtPriceX96)
 * This is a simplified zero-slippage quote, accounting for fee
 */
function computeV3Quote(
  amountIn: bigint,
  sqrtPriceX96: bigint,
  isToken0ToToken1: boolean,
  decimalsIn: number,
  decimalsOut: number,
  feeRate: number // in basis points (e.g., 500 = 0.05%)
): bigint {
  if (amountIn === 0n || sqrtPriceX96 === 0n) return 0n;
  
  // Apply fee to input
  const feeFactor = 1000000 - feeRate;
  const amountInAfterFee = (amountIn * BigInt(feeFactor)) / 1000000n;
  
  // price = (sqrtPriceX96)^2 / 2^192
  const Q192 = 2n ** 192n;
  const sqrtPriceSquared = sqrtPriceX96 * sqrtPriceX96;
  
  // Use floating point for precision with large numbers
  const amountInFloat = Number(amountInAfterFee);
  const priceFloat = Number(sqrtPriceSquared) / Number(Q192);
  
  if (isToken0ToToken1) {
    // Selling token0 for token1
    const amountOutFloat = amountInFloat * priceFloat;
    return BigInt(Math.floor(amountOutFloat));
  } else {
    // Selling token1 for token0
    const amountOutFloat = amountInFloat / priceFloat;
    return BigInt(Math.floor(amountOutFloat));
  }
}

/**
 * Compute local quote for a pool
 */
function computeLocalQuote(
  pool: PoolMetadata,
  state: PoolState,
  tokenIn: Address,
  amountIn: bigint
): LocalQuote | null {
  const isToken0In = tokenIn.toLowerCase() === pool.token0.toLowerCase();
  const tokenOut = isToken0In ? pool.token1 : pool.token0;
  const decimalsIn = isToken0In ? pool.token0Decimals : pool.token1Decimals;
  const decimalsOut = isToken0In ? pool.token1Decimals : pool.token0Decimals;
  
  let amountOut: bigint;
  
  if (state.family === 'univ2' || state.family === 'solidly') {
    if (!state.reserve0 || !state.reserve1) return null;
    
    const reserveIn = isToken0In ? state.reserve0 : state.reserve1;
    const reserveOut = isToken0In ? state.reserve1 : state.reserve0;
    const feeRate = state.fee ?? 30; // Default 0.3%
    
    amountOut = computeV2Quote(amountIn, reserveIn, reserveOut, feeRate);
  } else if (state.family === 'univ3' || state.family === 'algebra') {
    if (!state.sqrtPriceX96) return null;
    
    const feeRate = state.fee ?? 3000; // Default 0.3%
    
    amountOut = computeV3Quote(
      amountIn,
      state.sqrtPriceX96,
      isToken0In,
      decimalsIn,
      decimalsOut,
      feeRate
    );
  } else {
    return null;
  }
  
  if (amountOut === 0n) return null;
  
  // Calculate effective price
  const amountInHuman = Number(amountIn) / 10 ** decimalsIn;
  const amountOutHuman = Number(amountOut) / 10 ** decimalsOut;
  const effectivePrice = amountOutHuman / amountInHuman;
  
  // Estimate price impact (simplified)
  const priceImpactBps = 0; // Would need reserve depth for accurate calculation
  
  return {
    pool: pool.address,
    tokenIn,
    tokenOut,
    amountIn,
    amountOut,
    priceImpactBps,
    effectivePrice,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// OPPORTUNITY DETECTION
// ═══════════════════════════════════════════════════════════════════════════════

interface TokenPools {
  token: Address;
  symbol: string;
  pools: Array<{
    metadata: PoolMetadata;
    state: PoolState;
    isToken0: boolean;
    quoteToken: Address;
    quoteSymbol: string;
    quoteDecimals: number;
  }>;
}

/**
 * Group pools by tradeable token
 */
function groupPoolsByToken(
  pools: PoolMetadata[],
  states: Map<string, PoolState>
): TokenPools[] {
  const tokenPools = new Map<string, TokenPools>();
  
  for (const pool of pools) {
    const state = states.get(pool.address.toLowerCase());
    if (!state) continue;
    
    // Add for token0
    const t0Key = pool.token0.toLowerCase();
    if (!tokenPools.has(t0Key)) {
      tokenPools.set(t0Key, {
        token: pool.token0,
        symbol: pool.token0Symbol,
        pools: [],
      });
    }
    tokenPools.get(t0Key)!.pools.push({
      metadata: pool,
      state,
      isToken0: true,
      quoteToken: pool.token1,
      quoteSymbol: pool.token1Symbol,
      quoteDecimals: pool.token1Decimals,
    });
    
    // Add for token1
    const t1Key = pool.token1.toLowerCase();
    if (!tokenPools.has(t1Key)) {
      tokenPools.set(t1Key, {
        token: pool.token1,
        symbol: pool.token1Symbol,
        pools: [],
      });
    }
    tokenPools.get(t1Key)!.pools.push({
      metadata: pool,
      state,
      isToken0: false,
      quoteToken: pool.token0,
      quoteSymbol: pool.token0Symbol,
      quoteDecimals: pool.token0Decimals,
    });
  }
  
  // Only keep tokens with 2+ pools (arbitrageable)
  return [...tokenPools.values()].filter(t => t.pools.length >= 2);
}

/**
 * Get the price of the target token in USD for a pool
 * DexScreener priceUsd is for the BASE token of the pair.
 * If our target is the quote token, we need to invert.
 */
function getTokenPriceInPool(
  pool: { metadata: PoolMetadata; isToken0: boolean }
): number | null {
  const dexPrice = pool.metadata.priceUsd;
  if (!dexPrice) return null;
  
  // DexScreener's priceUsd is for baseToken (token0 in pair naming)
  // Our target token is either token0 or token1
  if (pool.isToken0) {
    // Our token IS the base token - use price directly
    return dexPrice;
  } else {
    // Our token is the quote token - we need price of quote in USD
    // If baseToken price = $X, and pair is BASE/QUOTE,
    // then QUOTE price = 1 / (BASE price in QUOTE) 
    // But we only have BASE price in USD, not BASE price in QUOTE
    // Actually, if baseToken=$X and quoteToken=$Y, then BASE/QUOTE pair means:
    // 1 BASE = (X/Y) QUOTE, so QUOTE = Y USD
    // DexScreener gives us BASE price in USD directly, not helpful for QUOTE
    
    // We need to check if quote token is a stablecoin (then it's ~$1)
    const quoteSymbol = pool.metadata.token1Symbol.toUpperCase();
    const stableSymbols = ['USDC', 'USDT0', 'USDH', 'USDE', 'USD₮0'];
    if (stableSymbols.includes(quoteSymbol)) {
      return 1.0;
    }
    
    // For WHYPE as quote: we can estimate from WHYPE/stable pools
    // But for now, return null if we can't determine
    return null;
  }
}

/**
 * Find arbitrage opportunities
 * Only compares pools with the same quote token to ensure price comparability
 */
function detectOpportunities(
  tokenPools: TokenPools[],
  tradeSizeUsd: number
): ArbOpportunity[] {
  const opportunities: ArbOpportunity[] = [];
  
  for (const { token, symbol, pools } of tokenPools) {
    // Skip if less than 2 pools
    if (pools.length < 2) continue;
    
    // Group pools by quote token for valid comparisons
    const poolsByQuote = new Map<string, typeof pools>();
    for (const pool of pools) {
      const quoteKey = pool.quoteToken.toLowerCase();
      const existing = poolsByQuote.get(quoteKey) ?? [];
      existing.push(pool);
      poolsByQuote.set(quoteKey, existing);
    }
    
    // Check each group with same quote token
    for (const [quoteToken, samePools] of poolsByQuote) {
      if (samePools.length < 2) continue;
      
      // For pools with same base and quote tokens, we can compare prices
      for (let i = 0; i < samePools.length; i++) {
        for (let j = i + 1; j < samePools.length; j++) {
          const poolA = samePools[i];
          const poolB = samePools[j];
          
          // Skip if same pool
          if (poolA.metadata.address === poolB.metadata.address) continue;
          
          // Get prices - use DexScreener price for base token
          // Since both pools have same base/quote pair, prices are directly comparable
          const priceA = poolA.metadata.priceUsd ?? 0;
          const priceB = poolB.metadata.priceUsd ?? 0;
          
          if (priceA === 0 || priceB === 0) continue;
          
          // Calculate spread
          const lowPrice = Math.min(priceA, priceB);
          const highPrice = Math.max(priceA, priceB);
          const spreadBps = ((highPrice - lowPrice) / lowPrice) * 10000;
          
          // Estimate costs (fees in V3 are typically in 1e6 units, e.g., 500 = 0.05%)
          // Convert to bps: fee/1e6 * 10000 = fee/100
          const feeA = poolA.state.fee ?? 30;
          const feeB = poolB.state.fee ?? 30;
          const buyFeeBps = feeA < 10000 ? feeA / 100 : feeA / 10000; // Handle both formats
          const sellFeeBps = feeB < 10000 ? feeB / 100 : feeB / 10000;
          const totalFeeBps = buyFeeBps + sellFeeBps;
          
          // Net profit after fees
          const netProfitBps = spreadBps - totalFeeBps;
          
          // Skip if not profitable (minimum 5 bps = 0.05%)
          if (netProfitBps < 5) continue;
          
          const estimatedProfitUsd = (netProfitBps / 10000) * tradeSizeUsd;
          
          // Determine buy/sell pools (buy low, sell high)
          const [buyPool, sellPool] = priceA < priceB 
            ? [poolA, poolB] 
            : [poolB, poolA];
          
          opportunities.push({
            baseToken: token,
            baseSymbol: symbol,
            buyPool: buyPool.metadata.address,
            buyDex: buyPool.metadata.dexId ?? 'unknown',
            buyPrice: Math.min(priceA, priceB),
            sellPool: sellPool.metadata.address,
            sellDex: sellPool.metadata.dexId ?? 'unknown',
            sellPrice: Math.max(priceA, priceB),
            spreadBps,
            netProfitBps,
            estimatedProfitUsd,
            confidence: spreadBps > 100 ? 'low' : spreadBps > 50 ? 'medium' : 'high',
          });
        }
      }
    }
  }
  
  // Sort by profit
  opportunities.sort((a, b) => b.netProfitBps - a.netProfitBps);
  
  return opportunities;
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  
  // Parse args
  const doScan = hasFlag('scan');
  const noCache = hasFlag('no-cache');
  const tokenFilter = arg('token');
  const tradeSizeUsd = arg('size') ? parseInt(arg('size')!) : 500;
  
  if (!doScan) {
    console.log(`
Arbitrage Scanner CLI

Usage:
  npx tsx src/scan-arb.ts --scan                        # Scan using cached pools (fast)
  npx tsx src/scan-arb.ts --scan --no-cache             # Force live discovery (slow)
  npx tsx src/scan-arb.ts --scan --token=KNTQ           # Scan specific token
  npx tsx src/scan-arb.ts --scan --size=1000            # Custom trade size ($)

First time setup:
  1. Build pool cache:  npx tsx src/cache-pools.ts --build
  2. Run scanner:       npx tsx src/scan-arb.ts --scan

The scanner uses cached pool discovery (0 API calls) and only fetches:
  - Fresh prices from DexScreener (1 batch call)
  - On-chain state for arbitrage calculation (~2 RPC calls per pool)

To refresh pool list: npx tsx src/cache-pools.ts --build

Options:
  --scan            Scan for opportunities
  --no-cache        Force live discovery (not recommended)
  --token=SYMBOL    Filter to specific token (e.g., KNTQ, WHYPE)
  --size=N          Trade size in USD for profit estimation (default: 500)
`);
    process.exit(0);
  }
  
  // Step 1: Load pools (cached or live)
  const pairs = await getPools(!noCache);
  
  if (pairs.length === 0) {
    console.log('\n❌ No pools available');
    console.log('   Run: npx tsx src/cache-pools.ts --build');
    process.exit(1);
  }
  
  // Step 2: Fetch pool metadata
  const poolMetadata = await fetchPoolMetadata(publicClient, pairs, rpc);
  
  // Step 3: Fetch pool states
  const poolStates = await fetchPoolStates(publicClient, poolMetadata);
  const stateMap = new Map(poolStates.map(s => [s.address.toLowerCase(), s]));
  
  // Step 4: Group by token
  const tokenPools = groupPoolsByToken(poolMetadata, stateMap);
  
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('ARBITRAGEABLE TOKENS');
  console.log('═══════════════════════════════════════════════════════════════');
  
  for (const tp of tokenPools) {
    console.log(`  ${tp.symbol.padEnd(8)} - ${tp.pools.length} pools`);
    for (const p of tp.pools) {
      console.log(`    └─ ${p.metadata.address.slice(0, 10)}... (${p.metadata.dexId ?? '?'}) vs ${p.quoteSymbol}`);
    }
  }
  
  // Step 5: Detect opportunities
  const opportunities = detectOpportunities(tokenPools, tradeSizeUsd);
  
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`ARBITRAGE OPPORTUNITIES (trade size: $${tradeSizeUsd})`);
  console.log('═══════════════════════════════════════════════════════════════');
  
  if (opportunities.length === 0) {
    console.log('  No opportunities found above minimum threshold (0.1%)');
  } else {
    for (const opp of opportunities) {
      const profitColor = opp.netProfitBps >= 50 ? '\x1b[32m' : opp.netProfitBps >= 20 ? '\x1b[33m' : '\x1b[0m';
      const reset = '\x1b[0m';
      
      console.log(`\n  ${opp.baseSymbol}`);
      console.log(`    Buy:  ${opp.buyPool.slice(0, 10)}... (${opp.buyDex}) @ $${opp.buyPrice.toFixed(6)}`);
      console.log(`    Sell: ${opp.sellPool.slice(0, 10)}... (${opp.sellDex}) @ $${opp.sellPrice.toFixed(6)}`);
      console.log(`    Spread: ${opp.spreadBps.toFixed(2)} bps`);
      console.log(`    ${profitColor}Net Profit: ${opp.netProfitBps.toFixed(2)} bps (~$${opp.estimatedProfitUsd.toFixed(2)})${reset}`);
      console.log(`    Confidence: ${opp.confidence}`);
    }
  }
  
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('SCAN COMPLETE');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`  Pools discovered: ${pairs.length}`);
  console.log(`  Pools with metadata: ${poolMetadata.length}`);
  console.log(`  Pools with state: ${poolStates.length}`);
  console.log(`  Arbitrageable tokens: ${tokenPools.length}`);
  console.log(`  Opportunities found: ${opportunities.length}`);
}

main().catch(e => { console.error(e); process.exit(1); });

