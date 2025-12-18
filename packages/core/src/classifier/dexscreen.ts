import { z } from 'zod';

/**
 * Token info from DexScreener
 */
const TokenSchema = z.object({
  address: z.string(),
  name: z.string().optional(),
  symbol: z.string().optional(),
});

/**
 * Full pair schema with liquidity, volume, and price data
 */
const PairSchema = z.object({
  chainId: z.string(),
  dexId: z.string().optional(),
  pairAddress: z.string(),
  baseToken: TokenSchema,
  quoteToken: TokenSchema,
  // Price data
  priceNative: z.string().optional(),
  priceUsd: z.string().optional(),
  // Liquidity and volume
  liquidity: z.object({
    usd: z.number().optional(),
    base: z.number().optional(),
    quote: z.number().optional(),
  }).optional(),
  volume: z.object({
    h24: z.number().optional(),
    h6: z.number().optional(),
    h1: z.number().optional(),
    m5: z.number().optional(),
  }).optional(),
  // Price changes
  priceChange: z.object({
    h24: z.number().optional(),
    h6: z.number().optional(),
    h1: z.number().optional(),
    m5: z.number().optional(),
  }).optional(),
  // Transaction counts
  txns: z.object({
    h24: z.object({ buys: z.number().optional(), sells: z.number().optional() }).optional(),
    h6: z.object({ buys: z.number().optional(), sells: z.number().optional() }).optional(),
    h1: z.object({ buys: z.number().optional(), sells: z.number().optional() }).optional(),
    m5: z.object({ buys: z.number().optional(), sells: z.number().optional() }).optional(),
  }).optional(),
  // Pool metadata hints (not always reliable)
  labels: z.array(z.string()).optional(),
  fdv: z.number().optional(),
});

export type DexScreenerPair = z.infer<typeof PairSchema>;

/**
 * Filter options for pool discovery
 */
export interface PoolDiscoveryFilter {
  minTvlUsd?: number;        // Minimum liquidity in USD
  minVol24hUsd?: number;     // Minimum 24h volume in USD
  minTxns24h?: number;       // Minimum transactions in 24h
  excludeDexIds?: string[];  // DEX IDs to exclude
  includeDexIds?: string[];  // DEX IDs to include (if set, only these)
}

/**
 * Fetch pairs for a token with optional filtering
 */
export async function fetchPairsByToken(
  token: string,
  filter?: PoolDiscoveryFilter
): Promise<DexScreenerPair[]> {
  const url = `https://api.dexscreener.com/token-pairs/v1/hyperevm/${token}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Dexscreener token fetch failed: ${res.status}`);
  const data = await res.json() as unknown[] | { pairs?: unknown[] };
  
  // API returns flat array, not { pairs: [...] }
  const rawPairs = Array.isArray(data) ? data : ((data as any)?.pairs ?? []);
  
  let pairs = rawPairs.map((p: any) => {
    try {
      return PairSchema.parse(p);
    } catch {
      // Partial parse for minimal data
      return PairSchema.partial().parse(p) as DexScreenerPair;
    }
  });
  
  // Apply filters
  if (filter) {
    pairs = filterPairs(pairs, filter);
  }
  
  return pairs;
}

/**
 * Fetch latest pair data
 */
export async function fetchPairLatest(chainPairId: string): Promise<DexScreenerPair[]> {
  const url = `https://api.dexscreener.com/latest/dex/pairs/${chainPairId}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Dexscreener pair fetch failed: ${res.status}`);
  const data = await res.json() as unknown;
  
  // Handle both array and object formats
  const rawPairs = Array.isArray(data) ? data : ((data as any)?.pairs ?? (data as any)?.pair ? [(data as any).pair] : []);
  
  const pairs = rawPairs.map((p: any) => {
    try {
      return PairSchema.parse(p);
    } catch {
      return PairSchema.partial().parse(p) as DexScreenerPair;
    }
  });
  return pairs;
}

/**
 * Search for pools on HyperEVM with filtering
 */
export async function searchPools(
  query: string,
  filter?: PoolDiscoveryFilter
): Promise<DexScreenerPair[]> {
  // Use search endpoint for broader discovery
  const url = `https://api.dexscreener.com/latest/dex/search/?q=${encodeURIComponent(query)}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Dexscreener search failed: ${res.status}`);
  const data = await res.json() as unknown;
  
  // Handle both array and object formats
  const rawPairs = Array.isArray(data) ? data : ((data as any)?.pairs ?? []);
  
  // Filter to HyperEVM only
  let pairs = rawPairs
    .filter((p: any) => p.chainId === 'hyperevm')
    .map((p: any) => {
      try {
        return PairSchema.parse(p);
      } catch {
        return PairSchema.partial().parse(p) as DexScreenerPair;
      }
    });
  
  if (filter) {
    pairs = filterPairs(pairs, filter);
  }
  
  return pairs;
}

/**
 * Fetch multiple pairs by addresses
 * NOTE: DexScreener doesn't support comma-separated addresses for this endpoint
 * Must fetch one at a time (rate limited to 300/min)
 */
export async function fetchPairsByAddresses(
  addresses: string[]
): Promise<DexScreenerPair[]> {
  const results: DexScreenerPair[] = [];
  const batchSize = 10; // Process 10 at a time to show progress
  
  console.log(`   Fetching ${addresses.length} pools (rate limited)...`);
  
  for (let i = 0; i < addresses.length; i++) {
    const addr = addresses[i].toLowerCase().replace(/^0x/, '');
    
    try {
      // Fetch single pair
      const pairs = await fetchPairLatest(`hyperevm:${addr}`);
      results.push(...pairs);
      
      // Show progress every 10 pools
      if ((i + 1) % batchSize === 0 || i === addresses.length - 1) {
        console.log(`   Progress: ${i + 1}/${addresses.length} (${results.length} with data)`);
      }
      
      // Rate limit: 300 req/min = ~200ms per request
      await new Promise(r => setTimeout(r, 220));
    } catch (e: any) {
      // Silently skip failed fetches
    }
  }
  
  return results;
}

/**
 * Apply filters to pairs
 */
function filterPairs(pairs: DexScreenerPair[], filter: PoolDiscoveryFilter): DexScreenerPair[] {
  return pairs.filter(pair => {
    // TVL filter
    if (filter.minTvlUsd !== undefined) {
      const tvl = pair.liquidity?.usd ?? 0;
      if (tvl < filter.minTvlUsd) return false;
    }
    
    // Volume filter
    if (filter.minVol24hUsd !== undefined) {
      const vol = pair.volume?.h24 ?? 0;
      if (vol < filter.minVol24hUsd) return false;
    }
    
    // Transaction count filter
    if (filter.minTxns24h !== undefined) {
      const txns = (pair.txns?.h24?.buys ?? 0) + (pair.txns?.h24?.sells ?? 0);
      if (txns < filter.minTxns24h) return false;
    }
    
    // DEX inclusion filter
    if (filter.includeDexIds && filter.includeDexIds.length > 0) {
      if (!pair.dexId || !filter.includeDexIds.includes(pair.dexId)) return false;
    }
    
    // DEX exclusion filter
    if (filter.excludeDexIds && filter.excludeDexIds.length > 0) {
      if (pair.dexId && filter.excludeDexIds.includes(pair.dexId)) return false;
    }
    
    return true;
  });
}

/**
 * Get price in USD from DexScreener pair
 */
export function getPairPriceUsd(pair: DexScreenerPair): number | null {
  if (pair.priceUsd) {
    return parseFloat(pair.priceUsd);
  }
  return null;
}

/**
 * Get TVL in USD from DexScreener pair
 */
export function getPairTvlUsd(pair: DexScreenerPair): number {
  return pair.liquidity?.usd ?? 0;
}

/**
 * Get 24h volume in USD from DexScreener pair
 */
export function getPairVol24hUsd(pair: DexScreenerPair): number {
  return pair.volume?.h24 ?? 0;
}
