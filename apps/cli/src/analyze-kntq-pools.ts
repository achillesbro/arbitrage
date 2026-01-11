#!/usr/bin/env tsx

/**
 * Analyze KNTQ pools: filter by TVL/volume, classify, and assess swap safety
 */

import { config } from 'dotenv';
import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, http, defineChain } from 'viem';
import { classifyPool, getProfileByKey, ROUTER_PROFILES } from '@amm-arb-bot/core';
import type { Address } from '@amm-arb-bot/core';

interface PoolData {
  poolAddress: string;
  baseToken: string;
  quoteToken: string;
  baseSymbol: string;
  quoteSymbol: string;
  dexId: string;
  tvlUsd: number;
  vol24hUsd: number;
}

interface KntqPoolsData {
  kntqAddress: string;
  pools: PoolData[];
  total: number;
  generatedAt: string;
}

interface AnalyzedPool extends PoolData {
  profileKey?: string;
  profileName?: string;
  family?: string;
  router?: Address;
  safeToSwap: boolean;
  swapSafetyReason: string;
}

// Map dexId from JSON to profile keys
const DEX_ID_TO_PROFILE: Record<string, string[]> = {
  'prjx': ['prjx_v3'],
  'nest': ['nest_algebra'],
  'ramses': ['ramses_v3', 'ramses_v2'],
  'hybra-finance': ['hybra_cl_v3', 'hybra_cl_v4', 'hybra_solidly'],
  'kittenswap': ['kittenswap_algebra'],
  'ultrasolid': ['ultrasolid_v3', 'ultrasolid_v2'],
};

// Pools that use Universal Router (unsafe based on user's experience)
const UNSAFE_PROFILES = new Set(['ramses_v3']); // Ramses V3 uses UR by default

function isProfileUnsafe(profileKey: string): boolean {
  return UNSAFE_PROFILES.has(profileKey);
}

function getProfileForDex(dexId: string, poolAddress: Address, family?: string): string | undefined {
  const candidates = DEX_ID_TO_PROFILE[dexId] || [];
  
  // If we have family info, filter by it
  if (family) {
    const familyMap: Record<string, string> = {
      'univ3': 'v3',
      'univ2': 'v2',
      'algebra': 'algebra',
      'univ2_solidly': 'solidly',
    };
    
    const familySuffix = familyMap[family];
    if (familySuffix) {
      const filtered = candidates.filter(k => {
        if (familySuffix === 'v3') return k.includes('_v3');
        if (familySuffix === 'v2') return k.includes('_v2');
        if (familySuffix === 'algebra') return k.includes('algebra');
        if (familySuffix === 'solidly') return k.includes('solidly');
        return false;
      });
      if (filtered.length > 0) return filtered[0];
    }
  }
  
  // Return first candidate or undefined
  return candidates[0];
}

async function analyzePool(
  pool: PoolData,
  publicClient: any,
  rpc: string
): Promise<AnalyzedPool> {
  const poolAddress = pool.poolAddress.toLowerCase() as Address;
  
  // Classify the pool
  let traits;
  let profileKey: string | undefined;
  let family: string | undefined;
  
  try {
    traits = await classifyPool(poolAddress, { rpc, preferCache: true });
    family = traits.family;
    
    // Try to determine profile key
    profileKey = getProfileForDex(pool.dexId, poolAddress, family);
    
    // If classification succeeded but we don't have a profile, try to match by factory
    if (!profileKey && traits.family) {
      // Fallback: try all profiles for this DEX
      const candidates = DEX_ID_TO_PROFILE[pool.dexId] || [];
      for (const candidate of candidates) {
        try {
          const profile = getProfileByKey(candidate);
          if (profile.family === traits.family) {
            profileKey = candidate;
            break;
          }
        } catch {}
      }
    }
  } catch (error) {
    console.error(`  ⚠️  Classification failed: ${error}`);
  }
  
  // Determine swap safety
  let safeToSwap = true;
  let swapSafetyReason = '✅ Safe';
  
  if (!profileKey) {
    safeToSwap = false;
    swapSafetyReason = '❌ Unknown profile - cannot determine safety';
  } else {
    const profile = getProfileByKey(profileKey);
    
    // Check if this profile uses Universal Router (unsafe)
    if (isProfileUnsafe(profileKey)) {
      safeToSwap = false;
      swapSafetyReason = '❌ UNSAFE: Uses Universal Router (known issue - tokens can be lost)';
    } else if (profile.meta?.urEnabled && profile.meta?.universalRouter) {
      // Other profiles with UR enabled - mark as unsafe for now
      safeToSwap = false;
      swapSafetyReason = '❌ UNSAFE: Uses Universal Router';
    } else {
      // Check if router is whitelisted (would need contract address, skip for now)
      safeToSwap = true;
      swapSafetyReason = `✅ Safe: Uses ${profile.name} router (${profile.router})`;
    }
  }
  
  return {
    ...pool,
    profileKey,
    profileName: profileKey ? getProfileByKey(profileKey).name : undefined,
    family,
    router: profileKey ? (getProfileByKey(profileKey).router as Address) : undefined,
    safeToSwap,
    swapSafetyReason,
  };
}

async function main() {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  
  // Load KNTQ pools data
  const cacheFile = resolve(__dirname, '../../../.cache/kntq-pools.json');
  const data: KntqPoolsData = JSON.parse(readFileSync(cacheFile, 'utf-8'));
  
  console.log('═'.repeat(80));
  console.log('KNTQ Pool Analysis');
  console.log('═'.repeat(80));
  console.log(`Total pools: ${data.total}`);
  console.log(`KNTQ Address: ${data.kntqAddress}`);
  console.log();
  
  // Filter: TVL > 10k and 24h volume > 5k
  const MIN_TVL = 10_000;
  const MIN_VOL_24H = 5_000;
  
  const filtered = data.pools.filter(p => 
    p.tvlUsd > MIN_TVL && p.vol24hUsd > MIN_VOL_24H
  );
  
  console.log(`Filter criteria: TVL > $${MIN_TVL.toLocaleString()}, 24h Volume > $${MIN_VOL_24H.toLocaleString()}`);
  console.log(`Filtered pools: ${filtered.length}`);
  console.log();
  
  // Setup RPC client
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  
  // Analyze each pool
  const analyzed: AnalyzedPool[] = [];
  
  for (let i = 0; i < filtered.length; i++) {
    const pool = filtered[i];
    console.log(`[${i + 1}/${filtered.length}] Analyzing ${pool.poolAddress}...`);
    console.log(`  Pair: ${pool.baseSymbol}/${pool.quoteSymbol}`);
    console.log(`  DEX: ${pool.dexId}`);
    console.log(`  TVL: $${pool.tvlUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}`);
    console.log(`  24h Vol: $${pool.vol24hUsd.toLocaleString(undefined, { maximumFractionDigits: 2 })}`);
    
    const analyzedPool = await analyzePool(pool, publicClient, rpc);
    analyzed.push(analyzedPool);
    
    console.log(`  Family: ${analyzedPool.family || 'unknown'}`);
    console.log(`  Profile: ${analyzedPool.profileName || 'unknown'} (${analyzedPool.profileKey || 'N/A'})`);
    console.log(`  Router: ${analyzedPool.router || 'N/A'}`);
    console.log(`  ${analyzedPool.swapSafetyReason}`);
    console.log();
  }
  
  // Summary
  console.log('═'.repeat(80));
  console.log('SUMMARY');
  console.log('═'.repeat(80));
  
  const safe = analyzed.filter(p => p.safeToSwap);
  const unsafe = analyzed.filter(p => !p.safeToSwap);
  
  console.log(`Total analyzed: ${analyzed.length}`);
  console.log(`✅ Safe to swap: ${safe.length}`);
  console.log(`❌ Unsafe to swap: ${unsafe.length}`);
  console.log();
  
  if (safe.length > 0) {
    console.log('✅ SAFE POOLS:');
    safe.forEach(p => {
      console.log(`  ${p.poolAddress}`);
      console.log(`    ${p.baseSymbol}/${p.quoteSymbol} on ${p.profileName || p.dexId}`);
      console.log(`    TVL: $${p.tvlUsd.toLocaleString()}, Vol: $${p.vol24hUsd.toLocaleString()}`);
    });
    console.log();
  }
  
  if (unsafe.length > 0) {
    console.log('❌ UNSAFE POOLS:');
    unsafe.forEach(p => {
      console.log(`  ${p.poolAddress}`);
      console.log(`    ${p.baseSymbol}/${p.quoteSymbol} on ${p.profileName || p.dexId}`);
      console.log(`    Reason: ${p.swapSafetyReason}`);
    });
    console.log();
  }
  
  // Export results
  const results = {
    filtered: analyzed.length,
    safe: safe.length,
    unsafe: unsafe.length,
    pools: analyzed,
  };
  
  console.log('═'.repeat(80));
  console.log('Results exported to console (structured data above)');
  console.log('═'.repeat(80));
}

main().catch(e => {
  console.error('Error:', e);
  process.exit(1);
});

