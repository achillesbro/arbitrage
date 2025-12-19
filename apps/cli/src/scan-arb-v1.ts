/**
 * Arbitrage Scanner V1 - Loop A Shell Candidates
 * 
 * Scans discovered pools, classifies them, reads on-chain state,
 * computes edge hints, and outputs shell candidates (structure only).
 * 
 * No quoting, encoding, sizing, or deadlines.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { dirname as pathDirname } from 'path';
import { config } from 'dotenv';
import { createPublicClient, http, defineChain, type Address } from 'viem';
import { 
  classifyPool, 
  type PoolTraits,
  getTokenMetadata,
  markQuarantined,
  loadQuarantine,
  isQuarantined,
  type ArbCandidateV1Shell,
  loadAllTraits,
  WHYPE,
} from '@amm-arb-bot/core';
import IUniswapV2Pair from '@amm-arb-bot/core/src/abi/IUniswapV2Pair.json';
import IUniswapV3Pool from '@amm-arb-bot/core/src/abi/IUniswapV3Pool.json';
import IAlgebraPool from '@amm-arb-bot/core/src/abi/IAlgebraPool.json';
import IHybraCLPoolV4 from '@amm-arb-bot/core/src/abi/IHybraCLPoolV4.json';

const __filename = fileURLToPath(import.meta.url);
const __dirname = pathDirname(__filename);
config({ path: join(__dirname, '../../../.env') });

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

interface DiscoveredPool {
  address: `0x${string}`;
  dexId: string;
  baseToken: `0x${string}`;
  quoteToken: `0x${string}`;
  baseSymbol?: string;
  quoteSymbol?: string;
  initialTvlUsd: number;
  initialVol24hUsd: number;
  discoveredAt: number;
  source: 'dexscreener';
}

interface PoolMeta {
  pool: Address;
  traits: PoolTraits;
  tvlUsd?: number;
  dexId?: string;
  state?: PoolState;
}

interface PoolState {
  token0: Address;
  token1: Address;
  // V2
  reserve0?: bigint;
  reserve1?: bigint;
  // V3/Algebra
  sqrtPriceX96?: bigint;
}

interface PairGroup {
  pairKey: string;
  tokenA: Address;  // canonical min
  tokenB: Address; // canonical max
  pools: PoolMeta[];
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════════

const CHAIN_ID = 999;
const DEFAULT_LIMIT = 50;
const DEFAULT_MIN_EDGE_BPS = 3;
const DEFAULT_MAX_POOLS_PER_PAIR = 10;

const limit = Number(process.env.SCAN_LIMIT || process.argv.find(a => a.startsWith('--limit='))?.split('=')[1] || DEFAULT_LIMIT);
const minEdgeBps = Number(process.env.SCAN_MIN_EDGE_BPS || process.argv.find(a => a.startsWith('--minEdgeBps='))?.split('=')[1] || DEFAULT_MIN_EDGE_BPS);
const maxPoolsPerPair = Number(process.env.SCAN_MAX_POOLS_PER_PAIR || process.argv.find(a => a.startsWith('--maxPoolsPerPair='))?.split('=')[1] || DEFAULT_MAX_POOLS_PER_PAIR);
const verbose = process.argv.includes('--verbose');

const rpc: string = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL || '';
if (!rpc) {
  throw new Error('RPC URL required. Set ALCHEMY_HYPEREVM_HTTP, RPC, or HYPEREVM_RPC_URL');
}

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Create canonical pair key
 */
function makePairKey(token0: Address, token1: Address): string {
  const t0 = token0.toLowerCase();
  const t1 = token1.toLowerCase();
  const tokenA = t0 < t1 ? t0 : t1;
  const tokenB = t0 < t1 ? t1 : t0;
  return `hyperevm:${tokenA}-${tokenB}`;
}

/**
 * Get token decimals (cached)
 */
function getDecimals(token: Address): number {
  const meta = getTokenMetadata(token);
  return meta?.decimals ?? 18; // Default to 18 if unknown
}

// ═══════════════════════════════════════════════════════════════════════════════
// POOL STATE READING
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Read V2 pool reserves
 */
async function readV2State(publicClient: any, pool: Address): Promise<PoolState | null> {
  try {
    const [token0, token1, reserves] = await Promise.all([
      publicClient.readContract({
        address: pool,
        abi: IUniswapV2Pair as any,
        functionName: 'token0',
      }),
      publicClient.readContract({
        address: pool,
        abi: IUniswapV2Pair as any,
        functionName: 'token1',
      }),
      publicClient.readContract({
        address: pool,
        abi: IUniswapV2Pair as any,
        functionName: 'getReserves',
      }),
    ]);
    
    const [reserve0, reserve1] = reserves as [bigint, bigint, number];
    return {
      token0: token0 as Address,
      token1: token1 as Address,
      reserve0,
      reserve1,
    };
  } catch (e: any) {
    return null;
  }
}

/**
 * Read V3 pool sqrtPriceX96
 */
async function readV3State(publicClient: any, pool: Address, traits?: any): Promise<PoolState | null> {
  try {
    // Check if this is a Hybra V4 tickSpacing pool - use V4 ABI
    const isTickSpacing = traits?.variant === 'tickSpacing';
    const abi = isTickSpacing ? (IHybraCLPoolV4 as any) : (IUniswapV3Pool as any);
    
    const [token0, token1, slot0] = await Promise.all([
      publicClient.readContract({
        address: pool,
        abi,
        functionName: 'token0',
      }),
      publicClient.readContract({
        address: pool,
        abi,
        functionName: 'token1',
      }),
      publicClient.readContract({
        address: pool,
        abi,
        functionName: 'slot0',
      }),
    ]);
    
    const sqrtPriceX96 = (slot0 as any)[0] as bigint;
    return {
      token0: token0 as Address,
      token1: token1 as Address,
      sqrtPriceX96,
    };
  } catch (e: any) {
    return null;
  }
}

/**
 * Read Algebra pool sqrtPriceX96
 * Uses manual decoding to avoid viem tuple decoding issues
 */
async function readAlgebraState(publicClient: any, pool: Address): Promise<PoolState | null> {
  try {
    // Read token0, token1, and liquidity directly (these work fine)
    const [token0, token1] = await Promise.all([
      publicClient.readContract({
        address: pool,
        abi: IAlgebraPool as any,
        functionName: 'token0',
      }),
      publicClient.readContract({
        address: pool,
        abi: IAlgebraPool as any,
        functionName: 'token1',
      }),
    ]);
    
    // Read globalState using encodeFunctionData + call to avoid tuple decoding issues
    // This is the same approach used in algebraSpot.ts
    const { encodeFunctionData, decodeAbiParameters } = await import('viem');
    const gsAbi = [{
      type: 'function',
      name: 'globalState',
      stateMutability: 'view',
      inputs: [],
      outputs: [
        { type: 'uint160' }, // price (sqrtPriceX96)
        { type: 'int24' },   // tick
        { type: 'uint16' },  // fee
        { type: 'uint16' },  // timepointIndex
        { type: 'uint8' },   // communityFeeToken0
        { type: 'uint8' },   // communityFeeToken1
        { type: 'bool' }     // unlocked
      ]
    }] as const;

    const calldata = encodeFunctionData({
      abi: gsAbi,
      functionName: 'globalState',
      args: []
    });

    const result = await publicClient.call({
      to: pool,
      data: calldata
    });

    if (!result.data || result.data === '0x') {
      return null;
    }

    // Decode manually: first 32 bytes (uint160) is sqrtPriceX96
    const decoded = decodeAbiParameters(
      [
        { type: 'uint160' }, // price
        { type: 'int24' },   // tick
        { type: 'uint16' },  // fee
        { type: 'uint16' },  // timepointIndex
        { type: 'uint8' },   // communityFeeToken0
        { type: 'uint8' },   // communityFeeToken1
        { type: 'bool' }     // unlocked
      ],
      result.data
    );
    
    const sqrtPriceX96 = decoded[0] as bigint;
    
    return {
      token0: token0 as Address,
      token1: token1 as Address,
      sqrtPriceX96,
    };
  } catch (e: any) {
    return null;
  }
}

/**
 * Read pool state based on family
 */
async function readPoolState(publicClient: any, pool: Address, traits: PoolTraits): Promise<PoolState | null> {
  if (traits.family === 'univ2') {
    return readV2State(publicClient, pool);
  } else if (traits.family === 'univ3') {
    return readV3State(publicClient, pool, traits);
  } else if (traits.family === 'algebra') {
    return readAlgebraState(publicClient, pool);
  }
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRICE CALCULATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Calculate spot price: amount of token1 per token0
 * Returns price as float (for relative comparison within same pair)
 * 
 * V2: price = reserve1 / reserve0 (amount of token1 per token0)
 * V3/Algebra: price = (sqrtPriceX96^2) / (2^192) (amount of token1 per token0)
 */
function calculateSpotPrice(state: PoolState): number | null {
  if (!state) return null;
  
  // V2: price = reserve1 / reserve0 (amount of token1 per token0)
  if (state.reserve0 !== undefined && state.reserve1 !== undefined) {
    if (state.reserve0 === 0n) return null;
    // Use float for relative comparison (decimals cancel out within same pair)
    return Number(state.reserve1) / Number(state.reserve0);
  }
  
  // V3/Algebra: price from sqrtPriceX96
  // sqrtPriceX96 = sqrt(price) * 2^96, where price = amount1/amount0
  // So price = (sqrtPriceX96^2) / (2^192)
  // For relative comparison within same pair, we can use the raw ratio
  if (state.sqrtPriceX96 !== undefined) {
    const Q96 = 2n ** 96n;
    const sqrtP = state.sqrtPriceX96;
    if (sqrtP === 0n) return null; // Invalid price
    
    // price = (sqrtP^2) / (Q96^2) = (sqrtP^2) / (2^192)
    // For relative comparison, we can use the raw ratio (decimals cancel out within same pair)
    // Use bigint division to maintain precision, then convert to float
    // To avoid overflow, we can compute: (sqrtP / Q96)^2
    // But since we need integer division, we'll do: (sqrtP^2) / (Q96^2)
    // However, this can overflow. Instead, compute as float: (Number(sqrtP) / Number(Q96))^2
    // This is safe for relative comparison within the same pair
    const sqrtPNum = Number(sqrtP);
    const Q96Num = Number(Q96);
    if (!isFinite(sqrtPNum) || !isFinite(Q96Num) || Q96Num === 0) return null;
    
    const price = (sqrtPNum / Q96Num) ** 2;
    if (!isFinite(price) || price <= 0) return null;
    return price;
  }
  
  return null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// SCANNER LOGIC
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  console.log('🔍 Arbitrage Scanner V1 - Loop A Shell Candidates\n');
  console.log(`   Limit: ${limit}`);
  console.log(`   Min edge: ${minEdgeBps} bps`);
  console.log(`   Max pools per pair: ${maxPoolsPerPair}`);
  
  // Step 1: Load discovered pools
  console.log('\n📂 Step 1: Loading discovered pools...');
  const discoveredFile = '.cache/discovered-pools.json';
  if (!existsSync(discoveredFile)) {
    throw new Error(`Discovery file not found: ${discoveredFile}. Run cache-pools-dexscreener.ts --build first.`);
  }
  
  const discoveredData = JSON.parse(readFileSync(discoveredFile, 'utf-8'));
  const discoveredPools = (discoveredData.pools || []) as DiscoveredPool[];
  console.log(`   Loaded ${discoveredPools.length} discovered pools`);
  
  // Step 2: Load quarantine
  console.log('\n🚫 Step 2: Loading quarantine...');
  const quarantine = loadQuarantine('.cache/quarantined-pools.json');
  console.log(`   Quarantined pools: ${quarantine.size}`);
  
  // Filter out quarantined pools
  const activePools = discoveredPools.filter(p => !isQuarantined(p.address, quarantine));
  console.log(`   Active pools: ${activePools.length}`);
  
  // Step 3: Classify pools
  console.log('\n🔬 Step 3: Classifying pools...');
  
  // Preload classification cache for fast lookups
  console.log('   Loading classification cache...');
  const traitsCache = loadAllTraits();
  console.log(`   Cached traits: ${traitsCache.size}`);
  
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  
  const publicClient = createPublicClient({
    chain,
    transport: http(rpc),
  });
  
  const poolMetas: PoolMeta[] = [];
  let classified = 0;
  let cached = 0;
  let failed = 0;
  
  for (const pool of activePools) {
    try {
      // Check in-memory cache first (much faster than file I/O per pool)
      const cachedTraits = traitsCache.get(pool.address.toLowerCase());
      let traits: PoolTraits;
      
      if (cachedTraits) {
        traits = cachedTraits;
        cached++;
      } else {
        // Not in cache, classify on-chain
        traits = await classifyPool(pool.address, { rpc, preferCache: false });
        // Update in-memory cache for next iteration
        traitsCache.set(pool.address.toLowerCase(), traits);
      }
      
      poolMetas.push({
        pool: pool.address,
        traits,
        tvlUsd: pool.initialTvlUsd,
        dexId: pool.dexId,
      });
      classified++;
    } catch (e: any) {
      console.log(`   ❌ ${pool.address}: ${e.message?.slice(0, 60)}...`);
      markQuarantined(pool.address, 'scanner_classify_failed');
      failed++;
    }
    
    // Rate limiting (only for on-chain classifications)
    if ((classified - cached) % 10 === 0 && classified > cached) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  
  console.log(`   ✅ Classified: ${classified} (${cached} cached, ${classified - cached} on-chain)`);
  console.log(`   ❌ Failed: ${failed}`);
  
  // Filter to WHYPE-denominated pools only (based on token0/token1 after classification)
  const whypePools = poolMetas.filter(meta => {
    const token0 = meta.traits.token0.toLowerCase();
    const token1 = meta.traits.token1.toLowerCase();
    const whypeLower = WHYPE.toLowerCase();
    return token0 === whypeLower || token1 === whypeLower;
  });
  
  console.log(`   🔍 WHYPE pools: ${whypePools.length} / ${poolMetas.length}`);
  
  // Step 4: Read on-chain state
  console.log('\n📊 Step 4: Reading on-chain state...');
  let stateRead = 0;
  let stateFailed = 0;
  
  for (const meta of whypePools) {
    try {
      const state = await readPoolState(publicClient, meta.pool, meta.traits);
      if (state) {
        meta.state = state;
        stateRead++;
      } else {
        markQuarantined(meta.pool, 'scanner_state_failed');
        stateFailed++;
      }
    } catch (e: any) {
      markQuarantined(meta.pool, 'scanner_state_failed');
      stateFailed++;
    }
    
    // Rate limiting
    if (stateRead % 10 === 0) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  
  console.log(`   ✅ State read: ${stateRead}`);
  console.log(`   ❌ Failed: ${stateFailed}`);
  
  // Filter out pools without state
  const poolsWithState = whypePools.filter(m => m.state);
  console.log(`   Pools with state: ${poolsWithState.length}`);
  
  // Step 5: Build pair index (WHYPE pairs only)
  console.log('\n🔗 Step 5: Building pair index...');
  const pairMap = new Map<string, PairGroup>();
  
  for (const meta of poolsWithState) {
    if (!meta.state) continue;
    
    // Ensure WHYPE is always tokenA (canonical ordering)
    const token0Lower = meta.state.token0.toLowerCase();
    const token1Lower = meta.state.token1.toLowerCase();
    const whypeLower = WHYPE.toLowerCase();
    
    // Determine which token is WHYPE
    const isToken0Whype = token0Lower === whypeLower;
    const isToken1Whype = token1Lower === whypeLower;
    
    if (!isToken0Whype && !isToken1Whype) {
      continue; // Skip pools that don't contain WHYPE (shouldn't happen after filter, but be safe)
    }
    
    // WHYPE is always tokenA, other token is tokenB
    const tokenA = WHYPE;
    const tokenB = isToken0Whype ? meta.state.token1 : meta.state.token0;
    const pairKey = makePairKey(tokenA, tokenB);
    
    if (!pairMap.has(pairKey)) {
      pairMap.set(pairKey, {
        pairKey,
        tokenA,
        tokenB,
        pools: [],
      });
    }
    
    pairMap.get(pairKey)!.pools.push(meta);
  }
  
  // Filter pairs with <2 pools and cap per pair
  const validPairs: PairGroup[] = [];
  for (const [key, group] of pairMap.entries()) {
    if (group.pools.length < 2) continue;
    
    // Sort by TVL (desc) and cap
    group.pools.sort((a, b) => (b.tvlUsd || 0) - (a.tvlUsd || 0));
    group.pools = group.pools.slice(0, maxPoolsPerPair);
    
    validPairs.push(group);
  }
  
  console.log(`   Valid pairs: ${validPairs.length}`);
  
  // Filter to WHYPE pairs only (pairs where tokenA is WHYPE)
  const whypePairs = validPairs.filter(pair => 
    pair.tokenA.toLowerCase() === WHYPE.toLowerCase()
  );
  console.log(`   WHYPE pairs: ${whypePairs.length}`);
  
  // Step 6: Compute edge hints
  console.log('\n💹 Step 6: Computing edge hints...');
  const candidates: ArbCandidateV1Shell[] = [];
  
  for (const pair of whypePairs) {
    const { tokenA, tokenB, pools } = pair;
    
    // tokenA is always WHYPE, tokenB is the other token
    // We need to compute:
    // - rateWhypeToX: how much tokenB (X) you get for 1 WHYPE
    // - rateXToWhype: how much WHYPE you get for 1 tokenB (X)
    
    // calculateSpotPrice returns price of token1 per token0
    const poolRates: Array<{ 
      pool: PoolMeta; 
      rateWhypeToX: number;  // tokenB per WHYPE
      rateXToWhype: number;   // WHYPE per tokenB
    }> = [];
    
    for (const pool of pools) {
      if (!pool.state) continue;
      
      // Calculate raw price (token1 per token0)
      const rawPrice = calculateSpotPrice(pool.state);
      if (rawPrice === null) continue;
      
      // Determine if token0 is WHYPE or tokenB
      const isToken0Whype = pool.state.token0.toLowerCase() === WHYPE.toLowerCase();
      
      let rateWhypeToX: number;
      let rateXToWhype: number;
      
      if (isToken0Whype) {
        // token0 = WHYPE, token1 = tokenB
        // rawPrice = token1/token0 = tokenB/WHYPE
        rateWhypeToX = rawPrice;
        // rateXToWhype = 1 / rateWhypeToX
        if (rawPrice <= 0 || rawPrice < 1e-10) continue;
        rateXToWhype = 1 / rawPrice;
        if (!isFinite(rateXToWhype) || rateXToWhype <= 0) continue;
      } else {
        // token0 = tokenB, token1 = WHYPE
        // rawPrice = token1/token0 = WHYPE/tokenB
        rateXToWhype = rawPrice;
        // rateWhypeToX = 1 / rateXToWhype
        if (rawPrice <= 0 || rawPrice < 1e-10) continue;
        rateWhypeToX = 1 / rawPrice;
        if (!isFinite(rateWhypeToX) || rateWhypeToX <= 0) continue;
      }
      
      poolRates.push({ pool, rateWhypeToX, rateXToWhype });
    }
    
    if (poolRates.length < 2) continue;
    
    // Filter out invalid rates
    const validRates = poolRates.filter(p => 
      p.rateWhypeToX > 0 && isFinite(p.rateWhypeToX) &&
      p.rateXToWhype > 0 && isFinite(p.rateXToWhype)
    );
    if (validRates.length < 2) continue;
    
    // Find best buy pool: max rateWhypeToX (best output tokenB per WHYPE)
    // Find best sell pool: max rateXToWhype (best output WHYPE per tokenB)
    const buyPool = validRates.reduce((best, curr) => 
      curr.rateWhypeToX > best.rateWhypeToX ? curr : best
    );
    const sellPool = validRates.reduce((best, curr) => 
      curr.rateXToWhype > best.rateXToWhype ? curr : best
    );
    
    if (buyPool.pool.pool === sellPool.pool.pool) continue; // Same pool, skip
    
    // Calculate edge hint in bps
    // edge = (sellWhypePerX * buyXPerWhype - 1) * 10000
    // This represents: if you buy X with WHYPE at buyPool, then sell X for WHYPE at sellPool
    const edgeBps = (sellPool.rateXToWhype * buyPool.rateWhypeToX - 1) * 10000;
    
    // Validate edge calculation result
    if (!isFinite(edgeBps) || edgeBps < minEdgeBps) continue;
    
    // Force WHYPE direction: tokenIn = WHYPE, tokenMid = tokenB, tokenOut = WHYPE
    const tokenIn = WHYPE;
    const tokenMid = tokenB;
    const tokenOut = WHYPE;
    
    const candidate: ArbCandidateV1Shell = {
      ts: Date.now(),
      chainId: 999,
      mode: 'loopA_v1_shell',
      pairKey: pair.pairKey,
      pool1: buyPool.pool.pool, // buy pool
      pool2: sellPool.pool.pool, // sell pool
      tokenIn,
      tokenMid,
      tokenOut,
      dex1: buyPool.pool.dexId,
      dex2: sellPool.pool.dexId,
      edgeHintBps: Math.round(edgeBps * 100) / 100, // Round to 2 decimals
      notes: [
        `anchor=WHYPE`,
        `pools=${pools.length}`,
        `buyDex=${buyPool.pool.dexId || 'unknown'}`,
        `sellDex=${sellPool.pool.dexId || 'unknown'}`,
        `buyTvl=${buyPool.pool.tvlUsd?.toFixed(0) || 'unknown'}`,
        `sellTvl=${sellPool.pool.tvlUsd?.toFixed(0) || 'unknown'}`,
      ],
    };
    
    candidates.push(candidate);
    
    if (verbose && candidates.length <= 2) {
      // Add second best combo if verbose
      const otherBuyPools = validRates.filter(p => p.pool.pool !== buyPool.pool.pool);
      const otherSellPools = validRates.filter(p => p.pool.pool !== sellPool.pool.pool);
      
      if (otherBuyPools.length > 0 && otherSellPools.length > 0) {
        const buy2 = otherBuyPools.reduce((best, curr) => 
          curr.rateWhypeToX > best.rateWhypeToX ? curr : best
        );
        const sell2 = otherSellPools.reduce((best, curr) => 
          curr.rateXToWhype > best.rateXToWhype ? curr : best
        );
        if (buy2.pool.pool !== sell2.pool.pool) {
          // Calculate edge using WHYPE-centric rates
          const edgeBps2 = (sell2.rateXToWhype * buy2.rateWhypeToX - 1) * 10000;
          if (isFinite(edgeBps2) && edgeBps2 >= minEdgeBps) {
            candidates.push({
              ...candidate,
              pool1: buy2.pool.pool,
              pool2: sell2.pool.pool,
              dex1: buy2.pool.dexId,
              dex2: sell2.pool.dexId,
              edgeHintBps: isFinite(edgeBps2) ? Math.round(edgeBps2 * 100) / 100 : 0,
              notes: [
                `anchor=WHYPE`,
                `pools=${pools.length}`,
                `buyDex=${buy2.pool.dexId || 'unknown'}`,
                `sellDex=${sell2.pool.dexId || 'unknown'}`,
                `buyTvl=${buy2.pool.tvlUsd?.toFixed(0) || 'unknown'}`,
                `sellTvl=${sell2.pool.tvlUsd?.toFixed(0) || 'unknown'}`,
              ],
            });
          }
        }
      }
    }
  }
  
  console.log(`   Candidates found: ${candidates.length}`);
  
  // Step 7: Filter and sort
  console.log('\n📊 Step 7: Filtering and sorting...');
  const filtered = candidates.filter(c => c.edgeHintBps >= minEdgeBps);
  filtered.sort((a, b) => b.edgeHintBps - a.edgeHintBps);
  const topCandidates = filtered.slice(0, limit);
  
  console.log(`   After filtering: ${filtered.length}`);
  console.log(`   Top ${limit}: ${topCandidates.length}`);
  
  // Step 8: Write candidates
  console.log('\n💾 Step 8: Writing candidates...');
  const cacheDir = '.cache';
  if (!existsSync(cacheDir)) {
    mkdirSync(cacheDir, { recursive: true });
  }
  
  const candidatesFile = join(cacheDir, 'candidates.json');
  const output = {
    candidates: topCandidates,
    scannedAt: Date.now(),
    count: topCandidates.length,
  };
  
  writeFileSync(candidatesFile, JSON.stringify(output, null, 2) + '\n', 'utf-8');
  console.log(`   ✅ Written ${topCandidates.length} candidates to ${candidatesFile}`);
  
  // Summary
  console.log('\n📈 Summary:');
  console.log(`   Discovered pools: ${discoveredPools.length}`);
  console.log(`   Classified: ${classified}`);
  console.log(`   WHYPE pools: ${whypePools.length}`);
  console.log(`   State read: ${stateRead}`);
  console.log(`   Valid pairs: ${validPairs.length}`);
  console.log(`   WHYPE pairs: ${whypePairs.length}`);
  console.log(`   Candidates: ${topCandidates.length}`);
  if (topCandidates.length > 0) {
    const bestEdge = topCandidates[0].edgeHintBps;
    const worstEdge = topCandidates[topCandidates.length - 1].edgeHintBps;
    console.log(`   Best edge: ${isFinite(bestEdge) ? bestEdge.toFixed(2) : 'invalid'} bps`);
    console.log(`   Worst edge: ${isFinite(worstEdge) ? worstEdge.toFixed(2) : 'invalid'} bps`);
  }
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});

