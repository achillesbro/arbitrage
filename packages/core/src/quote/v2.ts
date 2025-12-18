/**
 * V2/Solidly quote computation
 * 
 * Uses constant product formula: x * y = k
 * amountOut = (amountIn * fee * reserveOut) / (reserveIn * 10000 + amountIn * fee)
 */
import type { V2PoolState } from '../state/types.js';

/**
 * Compute V2 quote locally
 * 
 * @param amountIn - Input amount in raw units
 * @param reserveIn - Reserve of input token
 * @param reserveOut - Reserve of output token
 * @param feeBps - Fee in basis points (e.g., 30 = 0.3%)
 * @returns Output amount in raw units
 */
export function computeV2Quote(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeBps: number
): bigint {
  if (amountIn === 0n || reserveIn === 0n || reserveOut === 0n) return 0n;
  
  // Standard UniV2 formula with configurable fee
  // amountOut = (amountIn * (10000 - fee) * reserveOut) / (reserveIn * 10000 + amountIn * (10000 - fee))
  const feeFactor = BigInt(10000 - feeBps);
  const amountInWithFee = amountIn * feeFactor;
  const numerator = amountInWithFee * reserveOut;
  const denominator = reserveIn * 10000n + amountInWithFee;
  
  return numerator / denominator;
}

/**
 * Quote V2 pool swap
 * 
 * @param state - Pool state
 * @param tokenIn - Input token address
 * @param token0 - Token0 address of the pool
 * @param amountIn - Input amount
 * @returns Output amount
 */
export function quoteV2(
  state: V2PoolState,
  tokenIn: string,
  token0: string,
  amountIn: bigint
): bigint {
  const isToken0In = tokenIn.toLowerCase() === token0.toLowerCase();
  const reserveIn = isToken0In ? state.reserve0 : state.reserve1;
  const reserveOut = isToken0In ? state.reserve1 : state.reserve0;
  
  return computeV2Quote(amountIn, reserveIn, reserveOut, state.fee);
}

/**
 * Get effective price from V2 pool state (token1/token0)
 * 
 * @param state - Pool state
 * @param decimals0 - Decimals of token0
 * @param decimals1 - Decimals of token1
 * @returns Price as token1 per token0
 */
export function getV2Price(
  state: V2PoolState,
  decimals0: number,
  decimals1: number
): number {
  if (state.reserve0 === 0n) return 0;
  
  const reserve0Float = Number(state.reserve0) / (10 ** decimals0);
  const reserve1Float = Number(state.reserve1) / (10 ** decimals1);
  
  return reserve1Float / reserve0Float;
}

/**
 * Compute price impact for V2 swap
 * 
 * @param amountIn - Input amount
 * @param reserveIn - Reserve of input token
 * @param reserveOut - Reserve of output token
 * @param feeBps - Fee in basis points
 * @returns Price impact in basis points
 */
export function computeV2PriceImpact(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint,
  feeBps: number
): number {
  if (reserveIn === 0n || reserveOut === 0n) return 10000; // 100% impact
  
  // Spot price (no trade)
  const spotPrice = Number(reserveOut) / Number(reserveIn);
  
  // Execution price
  const amountOut = computeV2Quote(amountIn, reserveIn, reserveOut, feeBps);
  const executionPrice = Number(amountOut) / Number(amountIn);
  
  // Price impact = (spotPrice - executionPrice) / spotPrice
  const impact = (spotPrice - executionPrice) / spotPrice;
  
  return Math.round(impact * 10000); // Convert to bps
}

