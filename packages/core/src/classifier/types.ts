import type { Address } from '../dex/types.js';

export type Family = 'univ2' | 'univ2_solidly' | 'univ3' | 'algebra';

export interface PoolTraits {
  pool: Address;
  family: Family;
  token0: Address;
  token1: Address;
  fee?: number;         // v3 only
  stable?: boolean;     // solidly only
  liquidityOK: boolean; // > 0
  src: 'dexscreener' | 'onchain' | 'merged';
  ts: number;
}
