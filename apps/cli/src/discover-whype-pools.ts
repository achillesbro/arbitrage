#!/usr/bin/env tsx

/**
 * WHYPE Pool Discovery
 * 
 * Discovers pools containing WHYPE from Dexscreener, resolves router/quoter metadata,
 * and writes to .cache/whype-pools.json
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { config } from 'dotenv';
import { createPublicClient, http, defineChain, type Address } from 'viem';
import {
  WHYPE,
  classifyPool,
  getPoolMetadata,
  setPoolMetadata,
  getLockedProfile,
  setLockedProfile,
  getProfileByKey,
  getPoolFactory,
  ROUTER_PROFILES,
  type PoolTraits,
} from '@amm-arb-bot/core';
import { getRouterType, ROUTER_TYPES } from '@amm-arb-bot/core/src/arb/encodeArbSwap.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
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

interface WhypePool {
  address: `0x${string}`;
  family: 'univ3' | 'algebra' | 'univ2' | 'solidly';
  token0: `0x${string}`;
  token1: `0x${string}`;
  feeTier?: number; // For UniV3
  routerType?: string;
  router?: `0x${string}`;
  quoter?: `0x${string}`;
  profileKey?: string;
  deployer?: `0x${string}`; // For Algebra
  tvlUsd: number;
  volume24hUsd: number;
  isWhypeToken0: boolean; // true if WHYPE is token0, false if token1
  resolved: boolean; // true if router/quoter successfully resolved
  resolveError?: string; // error message if resolution failed
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════════

const CHAIN_ID = 999;
const DEXSCREENER_BASE_URL = process.env.DEXSCREENER_BASE_URL || 'https://api.dexscreener.com';

// ═══════════════════════════════════════════════════════════════════════════════
// HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function ensureCacheDir(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function normalizeAddr(a: string): string {
  return a.toLowerCase();
}

function isWhypePair(p: DiscoveredPool, whype: string): boolean {
  const whypeLower = normalizeAddr(whype);
  return normalizeAddr(p.baseToken) === whypeLower || normalizeAddr(p.quoteToken) === whypeLower;
}

// ═══════════════════════════════════════════════════════════════════════════════
// DEXSCREENER API
// ═══════════════════════════════════════════════════════════════════════════════

interface DexscreenerPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: { address?: string; symbol?: string };
  quoteToken?: { address?: string; symbol?: string };
  liquidity?: { usd?: number | null };
  volume?: { h24?: number | null };
  [key: string]: unknown;
}

async function fetchPairsForToken(token: Address): Promise<DexscreenerPair[]> {
  const url = `${DEXSCREENER_BASE_URL}/token-pairs/v1/hyperevm/${token}`;
  
  let retries = 3;
  let lastError: Error | null = null;
  
  while (retries > 0) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        if (res.status === 429) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          retries--;
          continue;
        }
        throw new Error(`Dexscreener API error: ${res.status} ${res.statusText}`);
      }
      
      const data = await res.json();
      let pairs: DexscreenerPair[];
      if (Array.isArray(data)) {
        pairs = data;
      } else if (data && typeof data === 'object' && 'pairs' in data && Array.isArray(data.pairs)) {
        pairs = data.pairs;
      } else {
        return [];
      }
      
      return pairs;
    } catch (e: any) {
      lastError = e;
      retries--;
      if (retries > 0) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (4 - retries)));
      }
    }
  }
  
  throw new Error(`Failed to fetch pairs for ${token} after retries: ${lastError?.message || 'unknown error'}`);
}

async function searchPoolsForToken(token: Address): Promise<DexscreenerPair[]> {
  const query = token.toLowerCase();
  const url = `${DEXSCREENER_BASE_URL}/latest/dex/search/?q=${encodeURIComponent(query)}`;
  
  let retries = 3;
  let lastError: Error | null = null;
  
  while (retries > 0) {
    try {
      const res = await fetch(url);
      if (!res.ok) {
        if (res.status === 429) {
          await new Promise(resolve => setTimeout(resolve, 2000));
          retries--;
          continue;
        }
        throw new Error(`Dexscreener search API error: ${res.status} ${res.statusText}`);
      }
      
      const data = await res.json() as unknown;
      let rawPairs: any[];
      if (Array.isArray(data)) {
        rawPairs = data;
      } else if (data && typeof data === 'object' && 'pairs' in data && Array.isArray((data as any).pairs)) {
        rawPairs = (data as any).pairs;
      } else {
        return [];
      }
      
      const tokenLower = token.toLowerCase();
      const pairs = rawPairs
        .filter((p: any) => {
          if (p.chainId !== 'hyperevm') return false;
          const baseAddr = p.baseToken?.address?.toLowerCase();
          const quoteAddr = p.quoteToken?.address?.toLowerCase();
          return baseAddr === tokenLower || quoteAddr === tokenLower;
        })
        .map((p: any) => p as DexscreenerPair);
      
      return pairs;
    } catch (e: any) {
      lastError = e;
      retries--;
      if (retries > 0) {
        await new Promise(resolve => setTimeout(resolve, 1000 * (4 - retries)));
      }
    }
  }
  
  throw new Error(`Failed to search pools for ${token} after retries: ${lastError?.message || 'unknown error'}`);
}

function normalizePool(pair: DexscreenerPair): DiscoveredPool | null {
  if (!pair.pairAddress || !pair.baseToken?.address || !pair.quoteToken?.address) {
    return null;
  }
  
  if (pair.chainId !== 'hyperevm') {
    return null;
  }
  
  const dexId = pair.dexId || 'unknown';
  const tvlUsd = pair.liquidity?.usd ?? 0;
  const vol24hUsd = pair.volume?.h24 ?? 0;
  
  const address = pair.pairAddress.toLowerCase() as `0x${string}`;
  const baseToken = pair.baseToken.address.toLowerCase() as `0x${string}`;
  const quoteToken = pair.quoteToken.address.toLowerCase() as `0x${string}`;
  
  return {
    address,
    dexId,
    baseToken,
    quoteToken,
    baseSymbol: pair.baseToken.symbol,
    quoteSymbol: pair.quoteToken.symbol,
    initialTvlUsd: tvlUsd,
    initialVol24hUsd: vol24hUsd,
    discoveredAt: Date.now(),
    source: 'dexscreener',
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// POOL RESOLUTION
// ═══════════════════════════════════════════════════════════════════════════════

async function resolvePoolMetadata(
  publicClient: any,
  pool: DiscoveredPool,
  whype: Address
): Promise<WhypePool | null> {
  const poolAddr = pool.address;
  const whypeLower = normalizeAddr(whype);
  
  try {
    // Classify pool to get family and traits
    const rpc = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL || '';
    const traits = await classifyPool(poolAddr, { rpc, preferCache: true });
    
    // Determine token0/token1 (pool may have WHYPE as base or quote)
    const baseLower = normalizeAddr(pool.baseToken);
    const quoteLower = normalizeAddr(pool.quoteToken);
    const isWhypeBase = baseLower === whypeLower;
    const isWhypeQuote = quoteLower === whypeLower;
    
    if (!isWhypeBase && !isWhypeQuote) {
      return null; // Not a WHYPE pair
    }
    
    // Get on-chain token0/token1 to determine which is WHYPE
    const POOL_ABI = [
      { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
      { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
    ] as const;
    
    const [token0, token1] = await Promise.all([
      publicClient.readContract({ address: poolAddr, abi: POOL_ABI, functionName: 'token0' }),
      publicClient.readContract({ address: poolAddr, abi: POOL_ABI, functionName: 'token1' }),
    ]) as [Address, Address];
    
    const token0Lower = normalizeAddr(token0);
    const token1Lower = normalizeAddr(token1);
    const isWhypeToken0 = token0Lower === whypeLower;
    
    if (!isWhypeToken0 && token1Lower !== whypeLower) {
      return null; // WHYPE not in pair (shouldn't happen)
    }
    
    // Get metadata
    let fee: number | undefined;
    let feeTier: number | undefined;
    if (traits.family === 'univ3' && traits.fee) {
      feeTier = traits.fee;
      fee = traits.fee;
    }
    
    // Resolve router/quoter/profile
    let profileKey: string | undefined = getLockedProfile(poolAddr);
    let router: Address | undefined;
    let routerType: string | undefined;
    let quoter: Address | undefined;
    let deployer: Address | undefined;
    let resolved = false;
    let resolveError: string | undefined;
    
    try {
      // Check if profile is cached and valid
      if (profileKey) {
        try {
          getProfileByKey(profileKey);
        } catch (e) {
          profileKey = undefined;
        }
      }
      
      // If no cached profile, try to resolve by factory
      if (!profileKey) {
        const factory = await getPoolFactory(publicClient, poolAddr);
        const factoryMatch = ROUTER_PROFILES.find(p => 
          p.factory && p.factory.toLowerCase() === factory.toLowerCase()
        );
        
        if (factoryMatch) {
          profileKey = factoryMatch.key;
          setLockedProfile(poolAddr, profileKey);
        } else {
          // Fallback: match by family
          const matchingProfiles = ROUTER_PROFILES.filter(p => {
            if (p.family !== traits.family) return false;
            if (traits.family === 'univ3') {
              const variant = (traits as any).variant;
              const profileVariant = p.meta?.variant;
              if (variant === 'feeTiered' && profileVariant === 'feeTiered') return true;
              if (variant === 'tickSpacing' && profileVariant === 'tickSpacing') return true;
              if (!variant && !profileVariant) return true;
            }
            return true;
          });
          
          if (matchingProfiles.length > 0) {
            profileKey = matchingProfiles[0].key;
            setLockedProfile(poolAddr, profileKey);
          }
        }
      }
      
      if (profileKey) {
        const profile = getProfileByKey(profileKey);
        router = profile.router as Address;
        routerType = getRouterType(router) || ROUTER_TYPES[router.toLowerCase()] || undefined;
        quoter = profile.quoterV2 as Address | undefined;
        deployer = (profile.meta?.algebraDeployer as Address | undefined) || undefined;
        
        // Cache metadata
        setPoolMetadata(poolAddr, {
          token0: token0 as string,
          token1: token1 as string,
          fee,
          tickSpacing: (traits as any).tickSpacing,
          stable: (traits as any).stable,
        });
        
        resolved = true;
      } else {
        resolveError = 'No matching profile found';
      }
    } catch (e: any) {
      resolveError = e.message?.slice(0, 100) || 'Unknown resolution error';
    }
    
    return {
      address: poolAddr,
      family: traits.family as 'univ3' | 'algebra' | 'univ2' | 'solidly',
      token0,
      token1,
      feeTier,
      routerType,
      router,
      quoter,
      profileKey,
      deployer,
      tvlUsd: pool.initialTvlUsd,
      volume24hUsd: pool.initialVol24hUsd,
      isWhypeToken0,
      resolved,
      resolveError,
    };
  } catch (e: any) {
    console.warn(`  ⚠️  Failed to resolve ${poolAddr}: ${e.message?.slice(0, 60)}`);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DISCOVERY
// ═══════════════════════════════════════════════════════════════════════════════

async function discoverWhypePools(
  whype: Address,
  minTvlUsd: number,
  minVol24hUsd: number,
  limitPerDex?: number,
  maxPools?: number
): Promise<WhypePool[]> {
  const whypeLower = normalizeAddr(whype);
  const rpc = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) {
    throw new Error('RPC URL required. Set ALCHEMY_HYPEREVM_HTTP, RPC, or HYPEREVM_RPC_URL');
  }
  
  const chain = defineChain({
    id: CHAIN_ID,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  
  const publicClient = createPublicClient({
    chain,
    transport: http(rpc),
  });
  
  console.log('🔍 Fetching pools from Dexscreener...');
  
  // Fetch from both endpoints
  const [tokenPairs, searchPairs] = await Promise.all([
    fetchPairsForToken(whype).catch(() => [] as DexscreenerPair[]),
    searchPoolsForToken(whype).catch(() => [] as DexscreenerPair[]),
  ]);
  
  console.log(`   Token-pairs endpoint: ${tokenPairs.length}`);
  console.log(`   Search endpoint: ${searchPairs.length}`);
  
  // Deduplicate
  const pairMap = new Map<string, DexscreenerPair>();
  for (const pair of [...tokenPairs, ...searchPairs]) {
    if (pair.pairAddress) {
      const key = pair.pairAddress.toLowerCase();
      if (!pairMap.has(key) || (pair.liquidity?.usd ?? 0) > (pairMap.get(key)?.liquidity?.usd ?? 0)) {
        pairMap.set(key, pair);
      }
    }
  }
  
  const uniquePairs = Array.from(pairMap.values());
  console.log(`   Unique pools: ${uniquePairs.length}`);
  
  // Normalize and filter
  const discoveredPools: DiscoveredPool[] = [];
  for (const pair of uniquePairs) {
    const normalized = normalizePool(pair);
    if (normalized && isWhypePair(normalized, whype)) {
      if (normalized.initialTvlUsd >= minTvlUsd && normalized.initialVol24hUsd >= minVol24hUsd) {
        discoveredPools.push(normalized);
      }
    }
  }
  
  console.log(`\n📊 Filtered pools (TVL >= $${minTvlUsd}, Vol24h >= $${minVol24hUsd}): ${discoveredPools.length}`);
  
  // Group by DEX and limit if needed
  if (limitPerDex) {
    const byDex = new Map<string, DiscoveredPool[]>();
    for (const pool of discoveredPools) {
      const dex = pool.dexId;
      if (!byDex.has(dex)) {
        byDex.set(dex, []);
      }
      byDex.get(dex)!.push(pool);
    }
    
    const limited: DiscoveredPool[] = [];
    for (const [dex, pools] of byDex.entries()) {
      const sorted = pools.sort((a, b) => b.initialTvlUsd - a.initialTvlUsd);
      limited.push(...sorted.slice(0, limitPerDex));
    }
    console.log(`   Limited to ${limitPerDex} per DEX: ${limited.length}`);
    discoveredPools.splice(0, discoveredPools.length, ...limited);
  }
  
  // Limit total if needed
  if (maxPools && discoveredPools.length > maxPools) {
    const sorted = discoveredPools.sort((a, b) => b.initialTvlUsd - a.initialTvlUsd);
    discoveredPools.splice(0, discoveredPools.length, ...sorted.slice(0, maxPools));
    console.log(`   Limited to ${maxPools} total: ${discoveredPools.length}`);
  }
  
  console.log('\n🔧 Resolving pool metadata...');
  
  const whypePools: WhypePool[] = [];
  let resolvedCount = 0;
  let failedCount = 0;
  
  for (let i = 0; i < discoveredPools.length; i++) {
    const pool = discoveredPools[i];
    process.stdout.write(`   [${i + 1}/${discoveredPools.length}] ${pool.address}... `);
    
    const resolved = await resolvePoolMetadata(publicClient, pool, whype);
    if (resolved) {
      whypePools.push(resolved);
      if (resolved.resolved) {
        resolvedCount++;
        console.log('✅');
      } else {
        failedCount++;
        console.log(`⚠️  (${resolved.resolveError})`);
      }
    } else {
      failedCount++;
      console.log('❌');
    }
    
    // Rate limiting
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  
  console.log(`\n✅ Resolved: ${resolvedCount} pools`);
  console.log(`⚠️  Failed/Unresolved: ${failedCount} pools`);
  
  return whypePools;
}

// ═══════════════════════════════════════════════════════════════════════════════
// OUTPUT
// ═══════════════════════════════════════════════════════════════════════════════

function writeWhypePools(pools: WhypePool[], outputPath: string): void {
  ensureCacheDir(outputPath);
  
  const data = {
    pools,
    discoveredAt: Date.now(),
    count: pools.length,
    resolvedCount: pools.filter(p => p.resolved).length,
  };
  
  writeFileSync(outputPath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  console.log(`\n✅ Written ${pools.length} pools to ${outputPath}`);
}

function printSummary(pools: WhypePool[]): void {
  console.log('\n📊 Summary:');
  console.log(`   Total pools: ${pools.length}`);
  
  // Per-family counts
  const byFamily = new Map<string, number>();
  for (const pool of pools) {
    byFamily.set(pool.family, (byFamily.get(pool.family) || 0) + 1);
  }
  console.log('\n   By family:');
  for (const [family, count] of Array.from(byFamily.entries()).sort((a, b) => b[1] - a[1])) {
    console.log(`     ${family}: ${count}`);
  }
  
  // Resolved count
  const resolved = pools.filter(p => p.resolved).length;
  console.log(`\n   Resolved (router/quoter): ${resolved}/${pools.length}`);
  
  // Top tokenMid candidates (non-WHYPE tokens)
  const tokenCounts = new Map<string, number>();
  for (const pool of pools) {
    const tokenMid = pool.isWhypeToken0 ? pool.token1 : pool.token0;
    tokenCounts.set(tokenMid.toLowerCase(), (tokenCounts.get(tokenMid.toLowerCase()) || 0) + 1);
  }
  
  const topTokens = Array.from(tokenCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10);
  
  console.log('\n   Top tokenMid candidates (by pool count):');
  for (const [token, count] of topTokens) {
    console.log(`     ${token}: ${count} pools`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// CLI
// ═══════════════════════════════════════════════════════════════════════════════

function parseArgs(): {
  whype: Address;
  minTvlUsd: number;
  minVol24hUsd: number;
  limitPerDex?: number;
  maxPools?: number;
  out: string;
} {
  const args = process.argv.slice(2);
  
  const getFlag = <T>(name: string, defaultValue: T, parser?: (v: string) => T): T => {
    for (const arg of args) {
      if (arg.startsWith(`--${name}=`)) {
        const value = arg.split('=')[1];
        if (parser) {
          return parser(value);
        }
        return value as T;
      }
    }
    return defaultValue;
  };
  
  return {
    whype: (getFlag('whype', WHYPE) as string).toLowerCase() as Address,
    minTvlUsd: getFlag('minTvlUsd', 10000, Number),
    minVol24hUsd: getFlag('minVol24hUsd', 5000, Number),
    limitPerDex: getFlag('limitPerDex', undefined, (v) => Number(v) || undefined),
    maxPools: getFlag('maxPools', undefined, (v) => Number(v) || undefined),
    out: getFlag('out', '.cache/whype-pools.json'),
  };
}

async function main() {
  const opts = parseArgs();
  
  console.log('═'.repeat(60));
  console.log('WHYPE Pool Discovery');
  console.log('═'.repeat(60));
  console.log(`WHYPE: ${opts.whype}`);
  console.log(`Min TVL: $${opts.minTvlUsd}`);
  console.log(`Min Vol24h: $${opts.minVol24hUsd}`);
  if (opts.limitPerDex) {
    console.log(`Limit per DEX: ${opts.limitPerDex}`);
  }
  if (opts.maxPools) {
    console.log(`Max pools: ${opts.maxPools}`);
  }
  console.log(`Output: ${opts.out}`);
  console.log('─'.repeat(60));
  console.log();
  
  const pools = await discoverWhypePools(
    opts.whype,
    opts.minTvlUsd,
    opts.minVol24hUsd,
    opts.limitPerDex,
    opts.maxPools
  );
  
  writeWhypePools(pools, opts.out);
  printSummary(pools);
}

main().catch((e) => {
  console.error('Error:', e);
  process.exit(1);
});
