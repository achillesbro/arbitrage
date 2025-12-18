#!/usr/bin/env tsx

/**
 * Pool Discovery Cache Builder
 * 
 * Discovers pools from DexScreener matching criteria and caches them.
 * Subsequent scans will use cached pool list and only fetch fresh prices.
 * 
 * Usage:
 *   npx tsx src/cache-pools.ts --build                    # Discover and cache pools
 *   npx tsx src/cache-pools.ts --build --minTvl=5000      # Custom filters
 *   npx tsx src/cache-pools.ts --show                     # Show cached pools
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, writeFileSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, http, defineChain, type Address, type PublicClient } from 'viem';
import {
  fetchPairsByToken,
  getPairTvlUsd,
  getPairVol24hUsd,
  type DexScreenerPair,
  type PoolDiscoveryFilter,
  // Classification
  classifyPool,
  // Health tracking
  initHealthTracking,
  recordFailure,
  isQuarantined,
  type PoolFamily,
} from '@amm-arb-bot/core';

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

const CACHE_DIR = resolve(__dirname, '../../../.cache');
const CACHE_FILE = resolve(CACHE_DIR, 'discovered-pools.json');
const META_CACHE = resolve(CACHE_DIR, 'pool-metadata.json');
const HEALTH_CACHE = resolve(CACHE_DIR, 'pool-health.json');

const DEFAULT_FILTER: PoolDiscoveryFilter = {
  minTvlUsd: 10_000,
  minVol24hUsd: 5_000,
};

const RPC = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';

const MAX_POOLS = 200;

// Expanded token list for discovery
// Note: These are seed tokens to query DexScreener. DexScreener returns ALL pairs
// containing these tokens, so we discover other tokens automatically.
const SCAN_TOKENS = [
  '0x5555555555555555555555555555555555555555', // WHYPE
  '0xB88339CB7199b77E23DB6E890353E22632Ba630f', // USDC
  '0x111111a1a0667d36bD57c0A9f569b98057111111', // USDH
  '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb', // USDT0
  '0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34', // USDe
  '0x9b498C3c8A0b8CD8BA1D9851d40D186F1872b44E', // PURR
  '0x000000000000780555bD0BCA3791f89f9542c2d6', // KNTQ
  '0xfD739d4e423301CE9385c1fb8850539D657C296D', // kHYPE
  '0x5748ae796AE46A4F1348a1693de4b50560485562', // LHYPE
  '0xBe6727B535545C67d5cAa73dEa54865B92CF7907', // UETH
  '0x9FDBdA0A5e284c32744D2f17Ee5c74B284993463', // UBTC
];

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
    const { mkdirSync } = require('fs');
    mkdirSync(CACHE_DIR, { recursive: true });
  }
}

function loadCache(): CachedPool[] {
  if (!existsSync(CACHE_FILE)) return [];
  try {
    return JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function saveCache(pools: CachedPool[]): void {
  ensureCacheDir();
  writeFileSync(CACHE_FILE, JSON.stringify(pools, null, 2), 'utf8');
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
] as const;

async function resolvePoolMetadata(
  client: PublicClient,
  pools: CachedPool[],
  metaCache: Map<string, CachedMetadata>,
  rpc: string
): Promise<{ classified: number; failed: number; skippedQuarantine: number; cached: number }> {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('RESOLVING POOL METADATA');
  console.log('═══════════════════════════════════════════════════════════════');
  
  let cached = 0;
  let classified = 0;
  let failed = 0;
  let skippedQuarantine = 0;
  
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i];
    const addr = pool.address.toLowerCase() as Address;
    
    // Progress indicator
    if ((i + 1) % 20 === 0 || i === pools.length - 1) {
      process.stdout.write(`\r  Processing: ${i + 1}/${pools.length}`);
    }
    
    // Skip quarantined pools
    if (isQuarantined(addr)) {
      skippedQuarantine++;
      continue;
    }
    
    // Check cache first
    if (metaCache.has(addr)) {
      cached++;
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
      
      const meta: CachedMetadata = {
        address: addr,
        family: traits.family as PoolFamily,
        token0: traits.token0,
        token1: traits.token1,
        token0Decimals: Number(dec0),
        token1Decimals: Number(dec1),
        fee: traits.fee,
        stable: traits.stable,
        dexId: pool.dexId,
        cachedAt: Date.now(),
      };
      
      metaCache.set(addr, meta);
      classified++;
      
    } catch (e: any) {
      failed++;
      // Record classification failure for health tracking
      recordFailure(addr, `Classification: ${e.message?.slice(0, 50)}`, 'unknown');
    }
  }
  
  console.log('\n');
  console.log(`  Cached: ${cached}, Classified: ${classified}, Failed: ${failed}, Quarantined: ${skippedQuarantine}`);
  
  // Save updated cache
  if (classified > 0) {
    saveMetadataCache(metaCache);
    console.log(`  Saved metadata cache (${metaCache.size} entries)`);
  }
  
  return { classified, failed, skippedQuarantine, cached };
}

// ═══════════════════════════════════════════════════════════════════════════════
// DISCOVERY
// ═══════════════════════════════════════════════════════════════════════════════

async function discoverPools(filter: PoolDiscoveryFilter): Promise<CachedPool[]> {
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log('DISCOVERING POOLS FROM DEXSCREENER');
  console.log('═══════════════════════════════════════════════════════════════');
  console.log(`Filters: TVL >= $${filter.minTvlUsd?.toLocaleString()}, Vol24h >= $${filter.minVol24hUsd?.toLocaleString()}`);
  console.log(`Tokens: ${SCAN_TOKENS.length}`);
  
  const allPairs: DexScreenerPair[] = [];
  const seenAddresses = new Set<string>();
  
  for (const token of SCAN_TOKENS) {
    try {
      console.log(`\nSearching pairs for ${token.slice(0, 10)}...`);
      const pairs = await fetchPairsByToken(token, filter);
      
      let added = 0;
      for (const pair of pairs) {
        const addr = pair.pairAddress.toLowerCase();
        if (!seenAddresses.has(addr)) {
          seenAddresses.add(addr);
          allPairs.push(pair);
          added++;
        }
      }
      
      console.log(`  Found ${pairs.length} pairs, ${added} new`);
      
      // Rate limit
      await new Promise(r => setTimeout(r, 300));
    } catch (e: any) {
      console.warn(`  Error: ${e.message}`);
    }
  }
  
  // Sort by TVL descending
  allPairs.sort((a, b) => getPairTvlUsd(b) - getPairTvlUsd(a));
  
  // Limit to MAX_POOLS
  const topPairs = allPairs.slice(0, MAX_POOLS);
  
  console.log('\n─────────────────────────────────────────────────────────────────');
  console.log(`DISCOVERED ${topPairs.length} POOLS`);
  console.log('─────────────────────────────────────────────────────────────────');
  
  const cached: CachedPool[] = topPairs.map(pair => ({
    address: pair.pairAddress,
    dexId: pair.dexId ?? 'unknown',
    baseToken: pair.baseToken.address,
    quoteToken: pair.quoteToken.address,
    baseSymbol: pair.baseToken.symbol ?? '?',
    quoteSymbol: pair.quoteToken.symbol ?? '?',
    initialTvl: getPairTvlUsd(pair),
    initialVol24h: getPairVol24hUsd(pair),
    discoveredAt: Date.now(),
  }));
  
  // Show summary by DEX
  const byDex = new Map<string, number>();
  for (const pool of cached) {
    byDex.set(pool.dexId, (byDex.get(pool.dexId) ?? 0) + 1);
  }
  
  console.log('\nBreakdown by DEX:');
  for (const [dex, count] of [...byDex.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${dex.padEnd(20)} ${count.toString().padStart(3)} pools`);
  }
  
  // Show summary by token
  const byBase = new Map<string, number>();
  for (const pool of cached) {
    byBase.set(pool.baseSymbol, (byBase.get(pool.baseSymbol) ?? 0) + 1);
  }
  
  console.log('\nTop 10 Base Tokens:');
  for (const [sym, count] of [...byBase.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
    console.log(`  ${sym.padEnd(10)} ${count.toString().padStart(3)} pools`);
  }
  
  return cached;
}

// ═══════════════════════════════════════════════════════════════════════════════
// SHOW
// ═══════════════════════════════════════════════════════════════════════════════

function showCache(): void {
  const cached = loadCache();
  
  if (cached.length === 0) {
    console.log('\n❌ No cached pools found. Run with --build to discover pools.');
    return;
  }
  
  console.log('\n═══════════════════════════════════════════════════════════════');
  console.log(`CACHED POOLS (${cached.length})`);
  console.log('═══════════════════════════════════════════════════════════════');
  
  const age = Date.now() - cached[0].discoveredAt;
  const hours = Math.floor(age / (1000 * 60 * 60));
  const minutes = Math.floor((age % (1000 * 60 * 60)) / (1000 * 60));
  
  console.log(`Discovered: ${new Date(cached[0].discoveredAt).toLocaleString()}`);
  console.log(`Age: ${hours}h ${minutes}m`);
  
  // Show summary
  const byDex = new Map<string, number>();
  for (const pool of cached) {
    byDex.set(pool.dexId, (byDex.get(pool.dexId) ?? 0) + 1);
  }
  
  console.log('\nBreakdown by DEX:');
  for (const [dex, count] of [...byDex.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`  ${dex.padEnd(20)} ${count.toString().padStart(3)} pools`);
  }
  
  console.log('\nTop 10 by initial TVL:');
  const sorted = [...cached].sort((a, b) => b.initialTvl - a.initialTvl);
  for (const pool of sorted.slice(0, 10)) {
    console.log(`  ${pool.address.slice(0, 10)}... | ${pool.dexId.padEnd(15)} | ${pool.baseSymbol.padEnd(6)}/${pool.quoteSymbol.padEnd(6)} | $${pool.initialTvl.toLocaleString().padStart(12)}`);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN
// ═══════════════════════════════════════════════════════════════════════════════

async function main() {
  const doBuild = hasFlag('build');
  const doShow = hasFlag('show');
  const skipMeta = hasFlag('skip-meta');
  const minTvl = arg('minTvl') ? parseInt(arg('minTvl')!) : DEFAULT_FILTER.minTvlUsd;
  const minVol = arg('minVol') ? parseInt(arg('minVol')!) : DEFAULT_FILTER.minVol24hUsd;
  
  if (!doBuild && !doShow) {
    console.log(`
Pool Discovery Cache Builder

Usage:
  npx tsx src/cache-pools.ts --build                    # Discover + classify pools
  npx tsx src/cache-pools.ts --build --minTvl=5000      # Custom TVL filter
  npx tsx src/cache-pools.ts --build --minVol=2000      # Custom volume filter
  npx tsx src/cache-pools.ts --build --skip-meta        # Skip metadata resolution
  npx tsx src/cache-pools.ts --show                     # Show cached pools

This tool discovers pools from DexScreener AND resolves their on-chain metadata.
Subsequent scans will skip discovery and metadata resolution, only fetching state.

Recommendation: Run --build weekly or when you want to discover new pools.
`);
    process.exit(0);
  }
  
  if (doShow) {
    showCache();
    process.exit(0);
  }
  
  if (doBuild) {
    // Initialize health tracking
    initHealthTracking(HEALTH_CACHE);
    
    const filter: PoolDiscoveryFilter = {
      minTvlUsd: minTvl,
      minVol24hUsd: minVol,
    };
    
    const pools = await discoverPools(filter);
    
    console.log(`\n💾 Saving ${pools.length} pools to cache...`);
    saveCache(pools);
    
    console.log('✅ Pool cache saved!');
    console.log(`   File: ${CACHE_FILE}`);
    console.log(`   Pools: ${pools.length}`);
    
    // Resolve metadata for all pools
    if (!skipMeta) {
      const chain = defineChain({
        id: 999,
        name: 'HyperEVM',
        nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
        rpcUrls: { default: { http: [RPC] } },
      });
      
      const client = createPublicClient({ chain, transport: http(RPC) });
      const metaCache = loadMetadataCache();
      
      const result = await resolvePoolMetadata(client, pools, metaCache, RPC);
      
      console.log(`\n✅ Metadata resolution complete!`);
      console.log(`   New classifications: ${result.classified}`);
      console.log(`   Already cached: ${result.cached}`);
      console.log(`   Failed/quarantined: ${result.failed + result.skippedQuarantine}`);
    }
    
    console.log(`\nNext: Run scanner with cached pools:`);
    console.log(`   npx tsx src/scan-arb-v2.ts --scan`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });

