/**
 * Quote façade - unified interface for all pool types
 */
import type { Address } from 'viem';
import type { PoolMeta, PoolState, V2PoolState, V3PoolState } from '../state/types.js';
import { quoteV2, getV2Price, computeV2PriceImpact } from './v2.js';
import { quoteV3, getV3Price, estimateV3PriceImpact } from './v3.js';

/**
 * Local quote result with metadata
 */
export interface LocalQuoteResult {
  amountOut: bigint;
  priceImpactBps: number;
  effectivePrice: number;  // tokenOut per tokenIn (human-readable)
}

/**
 * Quote a swap through any pool type
 * 
 * @param meta - Pool metadata
 * @param state - Pool state
 * @param tokenIn - Input token address
 * @param amountIn - Input amount in raw units
 * @returns Quote result with amount out and price impact
 */
export function quoteExactIn(
  meta: PoolMeta,
  state: PoolState,
  tokenIn: Address,
  amountIn: bigint
): LocalQuoteResult {
  const isToken0In = tokenIn.toLowerCase() === meta.token0.toLowerCase();
  const decimalsIn = isToken0In ? meta.token0Decimals : meta.token1Decimals;
  const decimalsOut = isToken0In ? meta.token1Decimals : meta.token0Decimals;
  
  let amountOut: bigint;
  let priceImpactBps: number;
  
  if (state.family === 'univ2' || state.family === 'solidly') {
    const v2State = state as V2PoolState;
    amountOut = quoteV2(v2State, tokenIn, meta.token0, amountIn);
    
    const reserveIn = isToken0In ? v2State.reserve0 : v2State.reserve1;
    const reserveOut = isToken0In ? v2State.reserve1 : v2State.reserve0;
    priceImpactBps = computeV2PriceImpact(amountIn, reserveIn, reserveOut, v2State.fee);
  } else {
    const v3State = state as V3PoolState;
    amountOut = quoteV3(v3State, tokenIn, meta.token0, amountIn);
    priceImpactBps = estimateV3PriceImpact(
      amountIn,
      v3State.liquidity,
      v3State.sqrtPriceX96,
      isToken0In,
      v3State.fee
    );
  }
  
  // Calculate effective price (tokenOut per tokenIn, human-readable)
  const amountInHuman = Number(amountIn) / (10 ** decimalsIn);
  const amountOutHuman = Number(amountOut) / (10 ** decimalsOut);
  const effectivePrice = amountInHuman > 0 ? amountOutHuman / amountInHuman : 0;
  
  return { amountOut, priceImpactBps, effectivePrice };
}

/**
 * Get spot price from pool (token1/token0)
 * 
 * @param meta - Pool metadata
 * @param state - Pool state
 * @returns Spot price as token1 per token0
 */
export function getSpotPrice(
  meta: PoolMeta,
  state: PoolState
): number {
  if (state.family === 'univ2' || state.family === 'solidly') {
    return getV2Price(state as V2PoolState, meta.token0Decimals, meta.token1Decimals);
  } else {
    return getV3Price(
      (state as V3PoolState).sqrtPriceX96,
      meta.token0Decimals,
      meta.token1Decimals
    );
  }
}

/**
 * Check if pool has sufficient liquidity for trade
 * 
 * @param state - Pool state
 * @param amountIn - Input amount
 * @param isToken0In - Direction
 * @returns true if pool can handle the trade
 */
export function hasLiquidity(
  state: PoolState,
  amountIn: bigint,
  isToken0In: boolean
): boolean {
  if (state.family === 'univ2' || state.family === 'solidly') {
    const v2State = state as V2PoolState;
    const reserveIn = isToken0In ? v2State.reserve0 : v2State.reserve1;
    const reserveOut = isToken0In ? v2State.reserve1 : v2State.reserve0;
    
    // Check that reserves are non-zero and input doesn't exceed reserve
    return reserveIn > 0n && reserveOut > 0n && amountIn < reserveIn;
  } else {
    const v3State = state as V3PoolState;
    // For V3, check that liquidity is non-zero
    return v3State.liquidity > 0n && v3State.sqrtPriceX96 > 0n;
  }
}

/**
 * Get fee in basis points (normalized across pool types)
 * 
 * V2/Solidly: fee is already in bps
 * V3/Algebra: fee is in PPM, convert to bps
 * 
 * @param state - Pool state
 * @returns Fee in basis points
 */
export function getFeeBps(state: PoolState): number {
  if (state.family === 'univ2' || state.family === 'solidly') {
    return state.fee;
  } else {
    // V3/Algebra: fee is in PPM (500 = 0.05% = 5 bps)
    return state.fee / 100;
  }
}

