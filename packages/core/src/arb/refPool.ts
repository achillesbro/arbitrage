import type { Address } from 'viem';
import type { PoolMeta, PoolState } from '../state/types.js';

type WithLiquidity = PoolMeta & { liquidityUsd?: number };

/**
 * Choose a reference pool for a pair group.
 *
 * Heuristic (cheap, cache-friendly):
 * - prefer higher `liquidityUsd` (if present; caller can inject from discovered-pools.json initialTvl)
 * - tie-breaker: lower fee
 * - tie-breaker: higher v3 liquidity / higher v2 reserves (proxy)
 */
export function chooseRefPool(pools: PoolMeta[], states: Map<string, PoolState>): Address {
  if (pools.length === 0) throw new Error('chooseRefPool: empty pools');

  const scored = pools.map((p) => {
    const meta = p as WithLiquidity;
    const st = states.get(p.address.toLowerCase());

    const liquidityUsd = meta.liquidityUsd ?? 0;
    const fee = typeof p.fee === 'number' ? p.fee : 0;

    // crude onchain-liquidity proxy (no extra RPC)
    let chainLiquidity = 0;
    if (st?.family === 'univ3' || st?.family === 'algebra') {
      chainLiquidity = Number(st.liquidity > 0n ? st.liquidity : 0n);
    } else if (st?.family === 'univ2' || st?.family === 'solidly') {
      // reserve magnitude proxy
      chainLiquidity = Number((st.reserve0 + st.reserve1) > 0n ? (st.reserve0 + st.reserve1) : 0n);
    }

    // weights: prefer USD liquidity; fallback to onchain proxy
    const score = liquidityUsd * 1e6 + Math.min(chainLiquidity, 1e12);
    return { pool: p.address as Address, score, fee };
  });

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.fee !== b.fee) return a.fee - b.fee;
    return a.pool.toLowerCase().localeCompare(b.pool.toLowerCase());
  });

  return scored[0].pool;
}


