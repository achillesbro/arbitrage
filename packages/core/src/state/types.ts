/**
 * State types for pool state reading
 */
import type { Address } from 'viem';

export type PoolFamily = 'univ2' | 'univ3' | 'algebra' | 'solidly';

/**
 * Metadata required to read pool state
 */
export interface PoolMeta {
  address: Address;
  family: PoolFamily;
  token0: Address;
  token1: Address;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;        // V3/Algebra fee in raw units (e.g., 500 = 0.05%)
  stable?: boolean;    // Solidly stable flag
  dexId?: string;      // DEX identifier for fee lookup
}

/**
 * V2 pool state (constant product AMM)
 */
export interface V2PoolState {
  family: 'univ2' | 'solidly';
  address: Address;
  reserve0: bigint;
  reserve1: bigint;
  fee: number;         // Fee in bps (e.g., 30 = 0.3%)
  timestamp: number;
}

/**
 * V3/Algebra pool state (concentrated liquidity)
 */
export interface V3PoolState {
  family: 'univ3' | 'algebra';
  address: Address;
  sqrtPriceX96: bigint;
  tick: number;
  liquidity: bigint;
  fee: number;         // Fee in raw units (e.g., 500 = 0.05%)
  timestamp: number;
}

/**
 * Union type for all pool states
 */
export type PoolState = V2PoolState | V3PoolState;

/**
 * Result of batch state read
 */
export interface BatchReadResult {
  states: Map<Address, PoolState>;
  failed: Address[];
  timestamp: number;
}

/**
 * Fee configuration for DEXes that use factory-level fees
 */
export interface DexFeeConfig {
  v2Fee: number;       // Default V2 fee in bps
  stableFee?: number;  // Solidly stable pool fee in bps
}

/**
 * Known DEX fee configurations
 */
export const DEX_FEES: Record<string, DexFeeConfig> = {
  // HyperSwap
  'hyperswap': { v2Fee: 30 },
  'hyperswap_v2': { v2Fee: 30 },
  'hyperswap_v3': { v2Fee: 30 },
  
  // PrjX (uses 0.01% fee on V3)
  'prjx': { v2Fee: 30 },
  
  // Ramses
  'ramses': { v2Fee: 30, stableFee: 5 },
  'ramses-v2': { v2Fee: 30, stableFee: 5 },
  
  // KittenSwap
  'kittenswap': { v2Fee: 30 },
  
  // Laminar
  'laminar': { v2Fee: 30 },
  
  // Default
  'default': { v2Fee: 30 },
};

/**
 * Get fee for a V2/Solidly pool based on DEX config
 */
export function getV2Fee(dexId: string | undefined, stable: boolean | undefined): number {
  const config = DEX_FEES[dexId ?? 'default'] ?? DEX_FEES['default'];
  if (stable && config.stableFee !== undefined) {
    return config.stableFee;
  }
  return config.v2Fee;
}

