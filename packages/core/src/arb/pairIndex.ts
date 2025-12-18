/**
 * Pair Index - groups pools by tradable pair with canonical keys
 * 
 * Canonical key format: chainId:tokenA-tokenB where tokenA < tokenB lexicographically
 * This ensures the same pair always maps to the same key regardless of pool ordering.
 */
import type { Address } from 'viem';
import type { PoolMeta, PoolState } from '../state/types.js';

/**
 * Pool entry in pair index with orientation
 */
export interface IndexedPool {
  meta: PoolMeta;
  state: PoolState;
  /** true if token0 is tokenA in canonical key */
  isCanonicalOrder: boolean;
}

/**
 * Pair group containing all pools trading the same pair
 */
export interface PairGroup {
  /** Canonical key: chainId:tokenA-tokenB */
  key: string;
  /** Lower token address (tokenA) */
  tokenA: Address;
  /** Higher token address (tokenB) */
  tokenB: Address;
  /** Token A symbol */
  symbolA: string;
  /** Token B symbol */
  symbolB: string;
  /** Token A decimals */
  decimalsA: number;
  /** Token B decimals */
  decimalsB: number;
  /** All pools trading this pair */
  pools: IndexedPool[];
}

/**
 * Token symbol cache for display
 */
const symbolCache = new Map<string, string>();

/**
 * Set token symbol in cache
 */
export function setTokenSymbol(address: Address, symbol: string): void {
  symbolCache.set(address.toLowerCase(), symbol);
}

/**
 * Get token symbol from cache
 */
export function getTokenSymbol(address: Address): string {
  return symbolCache.get(address.toLowerCase()) ?? address.slice(0, 10);
}

/**
 * Create canonical pair key
 * Ensures tokenA < tokenB lexicographically
 * 
 * @param chainId - Chain identifier
 * @param token0 - First token address
 * @param token1 - Second token address
 * @returns [canonicalKey, isToken0TokenA]
 */
export function makeCanonicalKey(
  chainId: string,
  token0: Address,
  token1: Address
): [string, boolean] {
  const t0Lower = token0.toLowerCase();
  const t1Lower = token1.toLowerCase();
  
  if (t0Lower < t1Lower) {
    return [`${chainId}:${t0Lower}-${t1Lower}`, true];
  } else {
    return [`${chainId}:${t1Lower}-${t0Lower}`, false];
  }
}

/**
 * Parse canonical key back to components
 */
export function parseCanonicalKey(key: string): { chainId: string; tokenA: Address; tokenB: Address } {
  const [chainId, pairPart] = key.split(':');
  const [tokenA, tokenB] = pairPart.split('-') as [Address, Address];
  return { chainId, tokenA, tokenB };
}

/**
 * Build pair index from pools and states
 * 
 * @param pools - Pool metadata array
 * @param states - Pool states map
 * @param chainId - Chain identifier (default: 'hyperevm')
 * @returns Map of canonical keys to pair groups
 */
export function buildPairIndex(
  pools: PoolMeta[],
  states: Map<Address, PoolState>,
  chainId: string = 'hyperevm'
): Map<string, PairGroup> {
  const index = new Map<string, PairGroup>();
  
  for (const meta of pools) {
    const state = states.get(meta.address);
    if (!state) continue; // Skip pools without state
    
    const [key, isCanonicalOrder] = makeCanonicalKey(chainId, meta.token0, meta.token1);
    
    let group = index.get(key);
    if (!group) {
      // Determine tokenA/tokenB based on canonical order
      const tokenA = isCanonicalOrder ? meta.token0 : meta.token1;
      const tokenB = isCanonicalOrder ? meta.token1 : meta.token0;
      const decimalsA = isCanonicalOrder ? meta.token0Decimals : meta.token1Decimals;
      const decimalsB = isCanonicalOrder ? meta.token1Decimals : meta.token0Decimals;
      
      group = {
        key,
        tokenA,
        tokenB,
        symbolA: getTokenSymbol(tokenA),
        symbolB: getTokenSymbol(tokenB),
        decimalsA,
        decimalsB,
        pools: [],
      };
      index.set(key, group);
    }
    
    group.pools.push({
      meta,
      state,
      isCanonicalOrder,
    });
  }
  
  return index;
}

/**
 * Get pools that have at least 2 venues (potential arb)
 */
export function getArbitrageablePairs(index: Map<string, PairGroup>): PairGroup[] {
  return Array.from(index.values()).filter(group => group.pools.length >= 2);
}

/**
 * Get all unique tokens from index
 */
export function getUniqueTokens(index: Map<string, PairGroup>): Set<Address> {
  const tokens = new Set<Address>();
  for (const group of index.values()) {
    tokens.add(group.tokenA);
    tokens.add(group.tokenB);
  }
  return tokens;
}

/**
 * Find all pairs containing a specific token
 */
export function getPairsForToken(
  index: Map<string, PairGroup>,
  token: Address
): PairGroup[] {
  const tokenLower = token.toLowerCase();
  return Array.from(index.values()).filter(
    group => 
      group.tokenA.toLowerCase() === tokenLower || 
      group.tokenB.toLowerCase() === tokenLower
  );
}

