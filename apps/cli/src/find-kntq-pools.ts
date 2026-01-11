#!/usr/bin/env node

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Address } from '@amm-arb-bot/core';

// KNTQ token address
const KNTQ_ADDRESS = '0x000000000000780555bd0bca3791f89f9542c2d6' as Address;
const DEXSCREENER_BASE_URL = process.env.DEXSCREENER_BASE_URL || 'https://api.dexscreener.com';

interface DexscreenerPair {
  chainId?: string;
  dexId?: string;
  pairAddress?: string;
  baseToken?: {
    address?: string;
    symbol?: string;
    name?: string;
  };
  quoteToken?: {
    address?: string;
    symbol?: string;
    name?: string;
  };
  liquidity?: {
    usd?: number | null;
    base?: number | null;
    quote?: number | null;
  };
  volume?: {
    h24?: number | null;
    [key: string]: number | null | undefined;
  };
  [key: string]: unknown;
}

interface KntqPool {
  poolAddress: string;
  baseToken: string;
  quoteToken: string;
  baseSymbol?: string;
  quoteSymbol?: string;
  dexId?: string;
  tvlUsd?: number;
  vol24hUsd?: number;
}

/**
 * Fetch pairs for a token using Dexscreener token-pairs endpoint
 */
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
      
      const data = await res.json() as unknown;
      
      // Handle both array and object formats
      let rawPairs: any[];
      if (Array.isArray(data)) {
        rawPairs = data;
      } else if (data && typeof data === 'object' && 'pairs' in data && Array.isArray((data as any).pairs)) {
        rawPairs = (data as any).pairs;
      } else {
        return [];
      }
      
      // Filter to HyperEVM only and where token is baseToken or quoteToken
      const tokenLower = token.toLowerCase();
      const pairs = rawPairs
        .filter((p: any) => {
          // Must be HyperEVM
          if (p.chainId !== 'hyperevm') return false;
          // Token must be in the pair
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
  
  throw new Error(`Failed to fetch pairs for ${token} after retries: ${lastError?.message || 'unknown error'}`);
}

/**
 * Search pools for a token using Dexscreener search endpoint
 */
async function searchPoolsForToken(token: Address): Promise<DexscreenerPair[]> {
  const query = token;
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
      
      // Handle both array and object formats
      let rawPairs: any[];
      if (Array.isArray(data)) {
        rawPairs = data;
      } else if (data && typeof data === 'object' && 'pairs' in data && Array.isArray((data as any).pairs)) {
        rawPairs = (data as any).pairs;
      } else {
        return [];
      }
      
      // Filter to HyperEVM only and where token is baseToken or quoteToken
      const tokenLower = token.toLowerCase();
      const pairs = rawPairs
        .filter((p: any) => {
          // Must be HyperEVM
          if (p.chainId !== 'hyperevm') return false;
          // Token must be in the pair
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

async function main() {
  const outputPath = join(process.cwd(), '.cache', 'kntq-pools.json');

  console.log('🔍 Fetching all pools with KNTQ as base or quote token from Dexscreener...');
  console.log(`📡 KNTQ address: ${KNTQ_ADDRESS}`);

  // Fetch from both endpoints in parallel
  const [tokenPairs, searchPairs] = await Promise.all([
    fetchPairsForToken(KNTQ_ADDRESS).catch((e) => {
      console.warn(`⚠️  Token-pairs endpoint failed: ${e.message}`);
      return [] as DexscreenerPair[];
    }),
    searchPoolsForToken(KNTQ_ADDRESS).catch((e) => {
      console.warn(`⚠️  Search endpoint failed: ${e.message}`);
      return [] as DexscreenerPair[];
    }),
  ]);

  console.log(`📊 Raw pairs from token-pairs endpoint: ${tokenPairs.length}`);
  console.log(`📊 Raw pairs from search endpoint: ${searchPairs.length}`);

  // Combine and deduplicate by pairAddress (keep the one with higher liquidity)
  const pairMap = new Map<string, DexscreenerPair>();
  for (const pair of [...tokenPairs, ...searchPairs]) {
    if (pair.pairAddress) {
      const key = pair.pairAddress.toLowerCase();
      const existing = pairMap.get(key);
      if (!existing || (pair.liquidity?.usd ?? 0) > (existing.liquidity?.usd ?? 0)) {
        pairMap.set(key, pair);
      }
    }
  }

  const uniquePairs = Array.from(pairMap.values());
  console.log(`📊 Unique pools after deduplication: ${uniquePairs.length}`);

  // Convert to output format
  const kntqPools: KntqPool[] = uniquePairs
    .filter((pair) => {
      // Validate required fields
      if (!pair.pairAddress || !pair.baseToken?.address || !pair.quoteToken?.address) {
        return false;
      }
      // Ensure KNTQ is in the pair (should already be filtered, but double-check)
      const baseAddr = pair.baseToken.address.toLowerCase();
      const quoteAddr = pair.quoteToken.address.toLowerCase();
      const kntqLower = KNTQ_ADDRESS.toLowerCase();
      return baseAddr === kntqLower || quoteAddr === kntqLower;
    })
    .map((pair) => ({
      poolAddress: pair.pairAddress!.toLowerCase(),
      baseToken: pair.baseToken!.address!.toLowerCase(),
      quoteToken: pair.quoteToken!.address!.toLowerCase(),
      baseSymbol: pair.baseToken?.symbol,
      quoteSymbol: pair.quoteToken?.symbol,
      dexId: pair.dexId,
      tvlUsd: pair.liquidity?.usd ?? undefined,
      vol24hUsd: pair.volume?.h24 ?? undefined,
    }));

  console.log(`✅ Found ${kntqPools.length} pools with KNTQ`);

  // Write output
  const output = {
    kntqAddress: KNTQ_ADDRESS.toLowerCase(),
    pools: kntqPools,
    total: kntqPools.length,
    generatedAt: new Date().toISOString(),
  };

  writeFileSync(outputPath, JSON.stringify(output, null, 2), 'utf-8');
  console.log(`💾 Written to: ${outputPath}`);
  console.log(`\n📋 Sample pools:`);
  kntqPools.slice(0, 10).forEach((pool, i) => {
    console.log(`  ${i + 1}. ${pool.poolAddress}`);
    console.log(`     Base:  ${pool.baseToken} ${pool.baseSymbol ? `(${pool.baseSymbol})` : ''}`);
    console.log(`     Quote: ${pool.quoteToken} ${pool.quoteSymbol ? `(${pool.quoteSymbol})` : ''}`);
    if (pool.dexId) console.log(`     DEX: ${pool.dexId}`);
    if (pool.tvlUsd) console.log(`     TVL: $${pool.tvlUsd.toLocaleString()}`);
  });
  if (kntqPools.length > 10) {
    console.log(`  ... and ${kntqPools.length - 10} more`);
  }
}

main().catch((e) => {
  console.error('❌ Error:', e);
  process.exit(1);
});

