import type { Address } from '../dex/types.js';

export type Family = 'univ2' | 'univ2_solidly' | 'univ3' | 'algebra';

export interface PoolTraits {
  pool: Address;
  family: Family;
  token0: Address;
  token1: Address;
  fee?: number;         // v3 fee-tiered only
  tickSpacing?: number; // v3 tick-spacing only (int24)
  stable?: boolean;     // solidly only
  variant?: 'feeTiered' | 'tickSpacing'; // univ3 variant
  liquidityOK: boolean; // > 0
  src: 'dexscreener' | 'onchain' | 'merged';
  ts: number;
}
