/**
 * Pool Discovery Builder - Dexscreener Integration
 * 
 * Discovers pools from Dexscreener API, filters by TVL/volume,
 * and writes to .cache/discovered-pools.json
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { dirname as pathDirname } from 'path';
import { config } from 'dotenv';
import type { Address } from 'viem';
import { createPublicClient, http, defineChain } from 'viem';
import { loadQuarantine, isQuarantined, markQuarantined, resetQuarantine, WHYPE } from '@amm-arb-bot/core';

const __filename = fileURLToPath(import.meta.url);
const __dirname = pathDirname(__filename);
config({ path: join(__dirname, '../../../.env') });

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export interface DiscoveredPool {
  address: `0x${string}`;
  dexId: string;
  baseToken: `0x${string}`;
  quoteToken: `0x${string}`;
  baseSymbol?: string;
  quoteSymbol?: string;
  initialTvlUsd: number;
  initialVol24hUsd: number;
  discoveredAt: number;  // ms timestamp
  source: 'dexscreener';
}

interface DiscoveryState {
  version: 1;
  whype: string;
  chainId: number;
  startedAt: number;
  updatedAt: number;
  queriedTokens: string[];      // lowercase addresses
  frontier: Array<{ token: string; depth: number }>;  // queue of {token, depth}
  discoveredPools: Record<string, number>; // poolAddress -> discoveredAt (ms)
  stats: {
    tokenQueries: number;
    poolsSeen: number;
    poolsKept: number;
    tokensEnqueued: number;
  };
}

interface QuarantinedToken {
  address: string;
  reason: string;
  firstSeenAt: number;
  lastSeenAt: number;
  count: number;
}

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
    [key: string]: number | null | undefined; // Allow other volume keys (h6, h1, etc.)
  };
  // Additional fields that may be present but we don't use
  [key: string]: unknown;
}

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIG
// ═══════════════════════════════════════════════════════════════════════════════

const DEXSCREENER_BASE_URL = process.env.DEXSCREENER_BASE_URL || 'https://api.dexscreener.com';
const CHAIN_ID = 999; // HyperEVM
const MIN_TVL_USD = Number(process.env.MIN_TVL_USD || '10000');
const MIN_VOL24H_USD = Number(process.env.MIN_VOL24H_USD || '5000');
const MAX_POOLS_PER_SEED = Number(process.env.MAX_POOLS_PER_SEED || '200');
const DEX_ALLOWLIST = process.env.DEX_ALLOWLIST 
  ? process.env.DEX_ALLOWLIST.split(',').map(s => s.trim()).filter(Boolean)
  : undefined;

// Default seed tokens (HyperEVM addresses)
const DEFAULT_SEEDS: Record<string, `0x${string}`> = {
  WHYPE: '0x5555555555555555555555555555555555555555',
  USDC: '0xb88339cb7199b77e23db6e890353e22632ba630f',
  USDT0: '0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb',
  USDH: '0x111111a1a0667d36bD57c0A9f569b98057111111',
};

// Get seed tokens from env or use defaults (WHYPE only for V1)
function getSeedTokens(): `0x${string}`[] {
  const envSeeds = process.env.DISCOVERY_SEEDS;
  if (envSeeds) {
    return envSeeds.split(',').map(s => s.trim()).filter(s => s.startsWith('0x')) as `0x${string}`[];
  }
  
  // V1 default: WHYPE only
  return [WHYPE];
}

// ═══════════════════════════════════════════════════════════════════════════════
// DEXSCREENER API
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Fetch pairs for a token from Dexscreener using token-pairs endpoint
 * 
 * API endpoint: GET /token-pairs/v1/{chainId}/{tokenAddress}
 * Returns: array of pairs directly (not wrapped in { pairs: [...] })
 * Docs: https://docs.dexscreener.com/api/reference
 * 
 * NOTE: This endpoint appears to be limited to 30 results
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
          // Rate limited - wait and retry
          await new Promise(resolve => setTimeout(resolve, 2000));
          retries--;
          continue;
        }
        throw new Error(`Dexscreener API error: ${res.status} ${res.statusText}`);
      }
      
      // According to API docs, /token-pairs/v1 returns an array directly
      const data = await res.json();
      
      // Handle both formats: direct array or { pairs: [...] }
      let pairs: DexscreenerPair[];
      if (Array.isArray(data)) {
        pairs = data as DexscreenerPair[];
      } else if (data && typeof data === 'object' && 'pairs' in data && Array.isArray(data.pairs)) {
        // Fallback for older API format
        pairs = data.pairs as DexscreenerPair[];
      } else {
        console.warn(`Unexpected API response format for ${token}, returning empty array`);
        return [];
      }
      
      // Warn if we're hitting what appears to be an API limit
      // Dexscreener API seems to cap results at 30 pairs per token
      if (pairs.length === 30) {
        console.warn(`   ⚠️  API returned exactly 30 pairs - this may be a hard limit. Some pools may be missing.`);
      }
      
      return pairs;
    } catch (e: any) {
      lastError = e;
      retries--;
      if (retries > 0) {
        // Exponential backoff
        await new Promise(resolve => setTimeout(resolve, 1000 * (4 - retries)));
      }
    }
  }
  
  throw new Error(`Failed to fetch pairs for ${token} after retries: ${lastError?.message || 'unknown error'}`);
}

/**
 * Search for pools using Dexscreener search endpoint
 * 
 * API endpoint: GET /latest/dex/search/?q={query}
 * This can discover more pools than the token-pairs endpoint
 * Docs: https://docs.dexscreener.com/api/reference
 */
async function searchPoolsForToken(token: Address): Promise<DexscreenerPair[]> {
  // Search by token address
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

/**
 * Normalize chain ID from Dexscreener response
 */
function normalizeChainId(chainId: string | undefined): number | null {
  if (!chainId) return null;
  
  // Dexscreener uses 'hyperevm' as chain identifier
  const normalized = chainId.toLowerCase();
  if (normalized === 'hyperevm' || normalized === '999') {
    return 999;
  }
  
  return null;
}

/**
 * Normalize pool data from Dexscreener response
 */
function normalizePool(pair: DexscreenerPair): DiscoveredPool | null {
  // Validate required fields
  if (!pair.pairAddress || !pair.baseToken?.address || !pair.quoteToken?.address) {
    return null;
  }
  
  // Check chain ID
  const chainId = normalizeChainId(pair.chainId);
  if (chainId !== CHAIN_ID) {
    return null;
  }
  
  // Get dexId (required)
  const dexId = pair.dexId || 'unknown';
  
  // Apply dex allowlist if provided
  if (DEX_ALLOWLIST && !DEX_ALLOWLIST.includes(dexId)) {
    return null;
  }
  
  // Get TVL and volume (defensive: handle null/undefined)
  // Don't filter here - let the discovery loop handle all filtering with proper logging
  const tvlUsd = pair.liquidity?.usd ?? 0;
  const vol24hUsd = pair.volume?.h24 ?? 0;
  
  // Normalize addresses (ensure lowercase for consistency)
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
// BFS EXPANSION HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

function normalizeAddr(a: string): string {
  return a.toLowerCase();
}

function isWhypePair(p: DiscoveredPool, whype: string): boolean {
  const whypeLower = normalizeAddr(whype);
  return normalizeAddr(p.baseToken) === whypeLower || normalizeAddr(p.quoteToken) === whypeLower;
}

function otherToken(p: DiscoveredPool, whype: string): string {
  const whypeLower = normalizeAddr(whype);
  const base = normalizeAddr(p.baseToken);
  const quote = normalizeAddr(p.quoteToken);
  return base === whypeLower ? quote : base;
}

// ═══════════════════════════════════════════════════════════════════════════════
// DISCOVERY STATE PERSISTENCE
// ═══════════════════════════════════════════════════════════════════════════════

const DISCOVERY_STATE_FILE = '.cache/discovery-state.json';
const QUARANTINED_TOKENS_FILE = '.cache/quarantined-tokens.json';

function loadDiscoveryState(): DiscoveryState | null {
  if (!existsSync(DISCOVERY_STATE_FILE)) {
    return null;
  }
  
  try {
    const data = JSON.parse(readFileSync(DISCOVERY_STATE_FILE, 'utf-8')) as DiscoveryState;
    // Validate version
    if (data.version !== 1) {
      console.warn('Discovery state version mismatch, starting fresh');
      return null;
    }
    return data;
  } catch (e: any) {
    console.warn(`Failed to load discovery state: ${e.message}`);
    return null;
  }
}

function saveDiscoveryState(state: DiscoveryState): void {
  state.updatedAt = Date.now();
  ensureCacheDir(DISCOVERY_STATE_FILE);
  writeFileSync(DISCOVERY_STATE_FILE, JSON.stringify(state, null, 2) + '\n', 'utf-8');
}

function loadQuarantinedTokens(): Map<string, QuarantinedToken> {
  const map = new Map<string, QuarantinedToken>();
  
  if (!existsSync(QUARANTINED_TOKENS_FILE)) {
    return map;
  }
  
  try {
    const data = JSON.parse(readFileSync(QUARANTINED_TOKENS_FILE, 'utf-8')) as { tokens?: QuarantinedToken[] };
    if (Array.isArray(data.tokens)) {
      for (const entry of data.tokens) {
        map.set(entry.address.toLowerCase(), entry);
      }
    }
  } catch (e: any) {
    console.warn(`Failed to load quarantined tokens: ${e.message}`);
  }
  
  return map;
}

function markTokenQuarantined(address: string, reason: string): void {
  const addr = address.toLowerCase();
  const now = Date.now();
  const tokens = loadQuarantinedTokens();
  
  const existing = tokens.get(addr);
  if (existing) {
    existing.reason = reason;
    existing.lastSeenAt = now;
    existing.count += 1;
  } else {
    tokens.set(addr, {
      address: addr,
      reason,
      firstSeenAt: now,
      lastSeenAt: now,
      count: 1,
    });
  }
  
  ensureCacheDir(QUARANTINED_TOKENS_FILE);
  const entries = Array.from(tokens.values()).sort((a, b) => a.address.localeCompare(b.address));
  writeFileSync(QUARANTINED_TOKENS_FILE, JSON.stringify({ tokens: entries }, null, 2) + '\n', 'utf-8');
}

function ensureCacheDir(filePath: string): void {
  const dir = dirname(filePath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// DISCOVERY LOGIC
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Discover pools using BFS graph expansion
 */
async function discoverPoolsBFS(
  whype: string,
  maxTokenQueries: number,
  maxDepth: number,
  minTvlUsd: number,
  minVol24hUsd: number,
  resume: boolean
): Promise<DiscoveredPool[]> {
  const whypeLower = normalizeAddr(whype);
  const quarantinedTokens = loadQuarantinedTokens();
  
  // Initialize or resume state
  let state: DiscoveryState;
  if (resume) {
    const existing = loadDiscoveryState();
    if (existing && existing.whype.toLowerCase() === whypeLower && existing.chainId === CHAIN_ID) {
      state = existing;
      console.log(`\n📂 Resuming discovery from state:`);
      console.log(`   Queried tokens: ${state.queriedTokens.length}`);
      console.log(`   Frontier size: ${state.frontier.length}`);
      console.log(`   Pools discovered: ${Object.keys(state.discoveredPools).length}`);
    } else {
      state = createInitialState(whype);
    }
  } else {
    state = createInitialState(whype);
  }
  
  // In-memory storage for pools (avoid refetching)
  const poolByAddress = new Map<string, DiscoveredPool>();
  
  // Track depth per token
  const tokenDepth = new Map<string, number>();
  for (const item of state.frontier) {
    tokenDepth.set(normalizeAddr(item.token), item.depth);
  }
  
  console.log(`\n🔍 BFS Expansion Discovery`);
  console.log(`   WHYPE: ${whype}`);
  console.log(`   Max token queries: ${maxTokenQueries}`);
  console.log(`   Max depth: ${maxDepth}`);
  console.log(`   Min TVL: $${minTvlUsd}`);
  console.log(`   Min Vol24h: $${minVol24hUsd}`);
  console.log(`   Starting frontier: ${state.frontier.length} tokens`);
  
  // BFS loop
  while (state.frontier.length > 0 && state.stats.tokenQueries < maxTokenQueries) {
    const item = state.frontier.shift()!;
    const token = normalizeAddr(item.token);
    const depth = item.depth;
    
    // Skip if already queried
    if (state.queriedTokens.includes(token)) {
      continue;
    }
    
    // Skip if quarantined
    if (quarantinedTokens.has(token)) {
      console.log(`   ⏭️  Skipping quarantined token: ${item.token} (${quarantinedTokens.get(token)?.reason})`);
      continue;
    }
    
    // Query token pairs
    state.stats.tokenQueries++;
    console.log(`\n📡 [${state.stats.tokenQueries}/${maxTokenQueries}] Querying token at depth ${depth}: ${item.token}`);
    
    try {
      // Fetch pairs (use both endpoints)
      const [tokenPairs, searchPairs] = await Promise.all([
        fetchPairsForToken(item.token as Address).catch(() => [] as DexscreenerPair[]),
        searchPoolsForToken(item.token as Address).catch(() => [] as DexscreenerPair[]),
      ]);
      
      // Combine and deduplicate
      const pairMap = new Map<string, DexscreenerPair>();
      for (const pair of [...tokenPairs, ...searchPairs]) {
        if (pair.pairAddress) {
          const key = pair.pairAddress.toLowerCase();
          if (!pairMap.has(key) || (pair.liquidity?.usd ?? 0) > (pairMap.get(key)?.liquidity?.usd ?? 0)) {
            pairMap.set(key, pair);
          }
        }
      }
      
      const pairs = Array.from(pairMap.values());
      console.log(`   Found ${pairs.length} pairs (token-pairs: ${tokenPairs.length}, search: ${searchPairs.length})`);
      
      // Normalize pairs
      const normalized = pairs
        .map(normalizePool)
        .filter((p): p is DiscoveredPool => p !== null);
      
      // Process each pool
      for (const pool of normalized) {
        state.stats.poolsSeen++;
        
        // Must be WHYPE pair
        if (!isWhypePair(pool, whype)) {
          continue;
        }
        
        // Apply filters
        if (pool.initialTvlUsd < minTvlUsd) continue;
        if (pool.initialVol24hUsd < minVol24hUsd) continue;
        
        // Keep pool
        const poolAddr = normalizeAddr(pool.address);
        const isNewPool = !state.discoveredPools[poolAddr];
        const shouldUpdate = isNewPool || pool.initialTvlUsd > (poolByAddress.get(poolAddr)?.initialTvlUsd ?? 0);
        
        if (shouldUpdate) {
          state.discoveredPools[poolAddr] = pool.discoveredAt;
          poolByAddress.set(poolAddr, pool);
          if (isNewPool) {
            state.stats.poolsKept++;
          }
        }
        
        // Extract other token and enqueue if not already queried/queued
        const other = otherToken(pool, whype);
        const otherLower = normalizeAddr(other);
        
        if (depth + 1 <= maxDepth) {
          const alreadyQueried = state.queriedTokens.includes(otherLower);
          const alreadyInFrontier = state.frontier.some(f => normalizeAddr(f.token) === otherLower);
          const alreadyQuarantined = quarantinedTokens.has(otherLower);
          
          if (!alreadyQueried && !alreadyInFrontier && !alreadyQuarantined) {
            state.frontier.push({ token: other, depth: depth + 1 });
            tokenDepth.set(otherLower, depth + 1);
            state.stats.tokensEnqueued++;
          }
        }
      }
      
      // Mark token as queried
      state.queriedTokens.push(token);
      
      // Persist state every 5 queries
      if (state.stats.tokenQueries % 5 === 0) {
        saveDiscoveryState(state);
        console.log(`   💾 State saved (pools: ${Object.keys(state.discoveredPools).length}, frontier: ${state.frontier.length})`);
      }
      
      // Rate limiting
      await new Promise(resolve => setTimeout(resolve, 500));
      
    } catch (e: any) {
      console.error(`   ❌ Error querying token ${item.token}: ${e.message}`);
      markTokenQuarantined(item.token, `query_failed: ${e.message?.slice(0, 50)}`);
      // Continue with next token
    }
  }
  
  // Final state save
  saveDiscoveryState(state);
  
  // Build final pool array
  const finalPools = Array.from(poolByAddress.values());
  
  // Sort: TVL DESC, Vol24h DESC, address ASC
  finalPools.sort((a, b) => {
    if (a.initialTvlUsd !== b.initialTvlUsd) {
      return b.initialTvlUsd - a.initialTvlUsd;
    }
    if (a.initialVol24hUsd !== b.initialVol24hUsd) {
      return b.initialVol24hUsd - a.initialVol24hUsd;
    }
    return a.address.localeCompare(b.address);
  });
  
  // Print stats
  console.log(`\n📊 Discovery Stats:`);
  console.log(`   Token queries: ${state.stats.tokenQueries}/${maxTokenQueries}`);
  console.log(`   Pools seen: ${state.stats.poolsSeen}`);
  console.log(`   Pools kept: ${state.stats.poolsKept}`);
  console.log(`   Tokens enqueued: ${state.stats.tokensEnqueued}`);
  console.log(`   Final pools: ${finalPools.length}`);
  
  // Show top 10 by TVL
  console.log(`\n📈 Top 10 pools by TVL:`);
  for (let i = 0; i < Math.min(10, finalPools.length); i++) {
    const p = finalPools[i];
    console.log(`   ${i + 1}. ${p.address} (${p.dexId}) - TVL: $${p.initialTvlUsd.toLocaleString()}, Vol24h: $${p.initialVol24hUsd.toLocaleString()}`);
  }
  
  return finalPools;
}

function createInitialState(whype: string): DiscoveryState {
  return {
    version: 1,
    whype,
    chainId: CHAIN_ID,
    startedAt: Date.now(),
    updatedAt: Date.now(),
    queriedTokens: [],
    frontier: [{ token: whype, depth: 0 }],
    discoveredPools: {},
    stats: {
      tokenQueries: 0,
      poolsSeen: 0,
      poolsKept: 0,
      tokensEnqueued: 0,
    },
  };
}

/**
 * Discover pools from Dexscreener (legacy mode - single seed)
 */
async function discoverPools(whypeOnly: boolean = true): Promise<DiscoveredPool[]> {
  const seeds = getSeedTokens();
  console.log(`\n🌱 Discovery seeds: ${seeds.length} tokens`);
  seeds.forEach(seed => console.log(`   ${seed}`));
  
  // Load quarantine
  const quarantinePath = '.cache/quarantined-pools.json';
  const quarantine = loadQuarantine(quarantinePath);
  console.log(`\n🚫 Quarantined pools: ${quarantine.size}`);
  
  const allPools: DiscoveredPool[] = [];
  let totalRawPools = 0;
  
  // Fetch pairs for each seed
  for (const seed of seeds) {
    console.log(`\n📡 Fetching pairs for ${seed}...`);
    try {
      // Try both endpoints to get maximum coverage
      const [tokenPairs, searchPairs] = await Promise.all([
        fetchPairsForToken(seed).catch(() => [] as DexscreenerPair[]),
        searchPoolsForToken(seed).catch(() => [] as DexscreenerPair[]),
      ]);
      
      // Combine and deduplicate by pairAddress
      const pairMap = new Map<string, DexscreenerPair>();
      for (const pair of [...tokenPairs, ...searchPairs]) {
        if (pair.pairAddress) {
          const key = pair.pairAddress.toLowerCase();
          // Keep the one with higher liquidity if duplicate
          if (!pairMap.has(key) || (pair.liquidity?.usd ?? 0) > (pairMap.get(key)?.liquidity?.usd ?? 0)) {
            pairMap.set(key, pair);
          }
        }
      }
      
      const pairs = Array.from(pairMap.values());
      totalRawPools += pairs.length;
      console.log(`   Token-pairs endpoint: ${tokenPairs.length}`);
      console.log(`   Search endpoint: ${searchPairs.length}`);
      console.log(`   Combined (deduped): ${pairs.length}`);
      
      // Note: Dexscreener API appears to limit token-pairs to 30 results
      // Search endpoint may return more, but also has limits
      
      // Debug: show sample pair structure if we got any
      if (pairs.length > 0) {
        const sample = pairs[0];
        console.log(`   Sample pair: chainId=${sample.chainId}, dexId=${sample.dexId}, pairAddress=${sample.pairAddress?.slice(0, 20)}...`);
        console.log(`   Sample liquidity: ${JSON.stringify(sample.liquidity)}`);
        console.log(`   Sample volume: ${JSON.stringify(sample.volume)}`);
      }
      
      // Normalize all pairs (no filtering yet)
      let normalized = pairs
        .map(normalizePool)
        .filter((p): p is DiscoveredPool => p !== null);
      
      const beforeFilters = normalized.length;
      
      // Apply quarantine filter
      normalized = normalized.filter(p => !isQuarantined(p.address, quarantine));
      const afterQuarantine = normalized.length;
      
      // Apply WHYPE-only filter if enabled
      if (whypeOnly) {
        const beforeWhypeFilter = normalized.length;
        normalized = normalized.filter(p => 
          p.baseToken.toLowerCase() === WHYPE.toLowerCase() || 
          p.quoteToken.toLowerCase() === WHYPE.toLowerCase()
        );
        if (beforeWhypeFilter > normalized.length) {
          console.log(`   WHYPE-only filter: kept ${normalized.length} / ${beforeWhypeFilter} pools`);
        }
      }
      
      // Apply TVL/volume filters
      const beforeTvlVol = normalized.length;
      normalized = normalized
        .filter(p => p.initialTvlUsd >= MIN_TVL_USD)
        .filter(p => p.initialVol24hUsd >= MIN_VOL24H_USD);
      if (beforeTvlVol > normalized.length) {
        console.log(`   TVL/Volume filter: kept ${normalized.length} / ${beforeTvlVol} pools (min TVL: $${MIN_TVL_USD}, min Vol24h: $${MIN_VOL24H_USD})`);
      }
      
      // Apply DEX allowlist if provided
      if (DEX_ALLOWLIST && DEX_ALLOWLIST.length > 0) {
        const beforeDex = normalized.length;
        normalized = normalized.filter(p => DEX_ALLOWLIST.includes(p.dexId));
        if (beforeDex > normalized.length) {
          console.log(`   DEX allowlist filter: kept ${normalized.length} / ${beforeDex} pools`);
        }
      }
      
      // Cap per seed
      normalized = normalized.slice(0, MAX_POOLS_PER_SEED);
      
      console.log(`   Kept: ${normalized.length}`);
      allPools.push(...normalized);
      
      // Rate limiting between seeds
      await new Promise(resolve => setTimeout(resolve, 500));
    } catch (e: any) {
      console.error(`   ❌ Error fetching pairs for ${seed}: ${e.message}`);
      // Continue with other seeds
    }
  }
  
  console.log(`\n📊 Total raw pools: ${totalRawPools}`);
  console.log(`📊 Total kept (before dedup): ${allPools.length}`);
  
  // Deduplicate by address (keep highest TVL)
  const poolMap = new Map<string, DiscoveredPool>();
  for (const pool of allPools) {
    const key = pool.address.toLowerCase();
    const existing = poolMap.get(key);
    if (!existing || pool.initialTvlUsd > existing.initialTvlUsd) {
      poolMap.set(key, pool);
    }
  }
  
  const deduplicated = Array.from(poolMap.values());
  console.log(`📊 After deduplication: ${deduplicated.length}`);
  
  // Sort deterministically: TVL DESC, Volume DESC, address ASC
  deduplicated.sort((a, b) => {
    if (a.initialTvlUsd !== b.initialTvlUsd) {
      return b.initialTvlUsd - a.initialTvlUsd; // DESC
    }
    if (a.initialVol24hUsd !== b.initialVol24hUsd) {
      return b.initialVol24hUsd - a.initialVol24hUsd; // DESC
    }
    return a.address.localeCompare(b.address); // ASC
  });
  
  // Count by dex
  const dexCounts = new Map<string, number>();
  for (const pool of deduplicated) {
    dexCounts.set(pool.dexId, (dexCounts.get(pool.dexId) || 0) + 1);
  }
  
  console.log(`\n📈 Per-DEX counts:`);
  for (const [dexId, count] of Array.from(dexCounts.entries()).sort((a, b) => b[1] - a[1])) {
    console.log(`   ${dexId}: ${count}`);
  }
  
  return deduplicated;
}

/**
 * Write discovered pools to cache
 */
function writeDiscoveredPools(pools: DiscoveredPool[]): void {
  const cacheFile = '.cache/discovered-pools.json';
  ensureCacheDir(cacheFile);
  
  // Write JSON (keep existing schema)
  const data = {
    pools,
    discoveredAt: Date.now(),
    count: pools.length,
  };
  
  writeFileSync(cacheFile, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  console.log(`\n✅ Written ${pools.length} pools to ${cacheFile}`);
}

// ═══════════════════════════════════════════════════════════════════════════════
// VALIDATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Validate discovered pools (read token0/token1 via RPC)
 */
async function validatePools(): Promise<void> {
  const cacheFile = '.cache/discovered-pools.json';
  
  if (!existsSync(cacheFile)) {
    throw new Error(`Cache file not found: ${cacheFile}. Run --build first.`);
  }
  
  const data = JSON.parse(readFileSync(cacheFile, 'utf-8'));
  const pools = (data.pools || []) as DiscoveredPool[];
  
  console.log(`\n🔍 Validating ${pools.length} pools...`);
  
  const rpc = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) {
    throw new Error('RPC URL required for validation. Set ALCHEMY_HYPEREVM_HTTP, RPC, or HYPEREVM_RPC_URL');
  }
  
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
  
  // Minimal ABI for token0/token1
  const POOL_ABI = [
    { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
    { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  ] as const;
  
  const validPools: DiscoveredPool[] = [];
  let quarantinedCount = 0;
  
  for (const pool of pools) {
    try {
      // Try to read token0 and token1
      await Promise.all([
        publicClient.readContract({
          address: pool.address,
          abi: POOL_ABI,
          functionName: 'token0',
        }),
        publicClient.readContract({
          address: pool.address,
          abi: POOL_ABI,
          functionName: 'token1',
        }),
      ]);
      
      // Success - pool is valid
      validPools.push(pool);
    } catch (e: any) {
      // Failed - quarantine it
      console.log(`   ❌ ${pool.address}: ${e.message?.slice(0, 60)}...`);
      markQuarantined(pool.address, 'validate_token0_token1_failed');
      quarantinedCount++;
    }
    
    // Rate limiting
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  
  console.log(`\n✅ Valid pools: ${validPools.length}`);
  console.log(`🚫 Quarantined: ${quarantinedCount}`);
  
  // Write updated discovered pools (without quarantined ones)
  writeDiscoveredPools(validPools);
}

// ═══════════════════════════════════════════════════════════════════════════════
// CLI
// ═══════════════════════════════════════════════════════════════════════════════

function parseArgs(): {
  command: string;
  mode: 'expand' | 'legacy';
  maxTokenQueries: number;
  maxDepth: number;
  minTvlUsd: number;
  minVol24hUsd: number;
  whype: string;
  resume: boolean;
  whypeOnly: boolean;
  verbose: boolean;
} {
  const args = process.argv.slice(2);
  const command = args[0] || '';
  
  // Parse flags
  const getFlag = (name: string, defaultValue: string | number | boolean): string | number | boolean => {
    for (const arg of args) {
      if (arg.startsWith(`--${name}=`)) {
        const value = arg.split('=')[1];
        if (typeof defaultValue === 'number') {
          return Number(value) || defaultValue;
        }
        if (typeof defaultValue === 'boolean') {
          return value === 'true' || value === '1';
        }
        return value;
      }
      if (arg === `--${name}` && typeof defaultValue === 'boolean') {
        return true;
      }
      if (arg === `--no-${name}` && typeof defaultValue === 'boolean') {
        return false;
      }
    }
    return defaultValue;
  };
  
  return {
    command,
    mode: (getFlag('mode', 'expand') as string) === 'expand' ? 'expand' : 'legacy',
    maxTokenQueries: getFlag('maxTokenQueries', 120) as number,
    maxDepth: getFlag('maxDepth', 3) as number,
    minTvlUsd: getFlag('minTvlUsd', MIN_TVL_USD) as number,
    minVol24hUsd: getFlag('minVol24hUsd', MIN_VOL24H_USD) as number,
    whype: (getFlag('whype', WHYPE) as string).toLowerCase(),
    resume: getFlag('resume', false) as boolean,
    whypeOnly: getFlag('whype-only', true) as boolean,
    verbose: getFlag('verbose', false) as boolean,
  };
}

async function main() {
  const opts = parseArgs();
  
  if (opts.command === '--build') {
    if (opts.mode === 'expand') {
      console.log('🔍 Building pool discovery cache (BFS Expansion Mode)...');
      console.log(`   Mode: expand`);
      console.log(`   Max token queries: ${opts.maxTokenQueries}`);
      console.log(`   Max depth: ${opts.maxDepth}`);
      console.log(`   Min TVL: $${opts.minTvlUsd}`);
      console.log(`   Min Vol24h: $${opts.minVol24hUsd}`);
      console.log(`   WHYPE: ${opts.whype}`);
      console.log(`   Resume: ${opts.resume ? 'yes' : 'no'}`);
      
      const pools = await discoverPoolsBFS(
        opts.whype,
        opts.maxTokenQueries,
        opts.maxDepth,
        opts.minTvlUsd,
        opts.minVol24hUsd,
        opts.resume
      );
      writeDiscoveredPools(pools);
      
      console.log(`\n✅ Discovery complete: ${pools.length} pools`);
    } else {
      // Legacy mode
      console.log('🔍 Building pool discovery cache from Dexscreener (Legacy Mode)...');
      console.log(`   MIN_TVL_USD: ${MIN_TVL_USD}`);
      console.log(`   MIN_VOL24H_USD: ${MIN_VOL24H_USD}`);
      console.log(`   MAX_POOLS_PER_SEED: ${MAX_POOLS_PER_SEED}`);
      console.log(`   WHYPE-only filter: ${opts.whypeOnly ? 'enabled' : 'disabled'}`);
      if (DEX_ALLOWLIST) {
        console.log(`   DEX_ALLOWLIST: ${DEX_ALLOWLIST.join(', ')}`);
      }
      
      const pools = await discoverPools(opts.whypeOnly);
      writeDiscoveredPools(pools);
      
      console.log(`\n✅ Discovery complete: ${pools.length} pools`);
    }
  } else if (opts.command === '--validate') {
    await validatePools();
    console.log('\n✅ Validation complete');
  } else if (opts.command === '--reset-quarantine') {
    resetQuarantine();
    console.log('✅ Quarantine file reset');
  } else {
    console.error('Usage:');
    console.error('  npx tsx apps/cli/src/cache-pools-dexscreener.ts --build [--mode=expand|legacy] [--maxTokenQueries=120] [--maxDepth=3] [--resume]');
    console.error('  npx tsx apps/cli/src/cache-pools-dexscreener.ts --validate');
    console.error('  npx tsx apps/cli/src/cache-pools-dexscreener.ts --reset-quarantine');
    console.error('\nBFS Expansion flags:');
    console.error('  --mode=expand          Use BFS graph expansion (default)');
    console.error('  --maxTokenQueries=120  Max API calls to Dexscreener');
    console.error('  --maxDepth=3           Max BFS depth from WHYPE');
    console.error('  --minTvlUsd=10000      Minimum TVL filter');
    console.error('  --minVol24hUsd=5000    Minimum 24h volume filter');
    console.error('  --whype=0x...          WHYPE token address');
    console.error('  --resume               Resume from .cache/discovery-state.json');
    process.exit(1);
  }
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});

