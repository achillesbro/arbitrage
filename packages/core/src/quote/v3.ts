/**
 * V3/Algebra quote computation
 * 
 * Uses sqrtPriceX96 for price derivation.
 * This is a zero-slippage approximation that's accurate for small trades.
 * For larger trades, use on-chain quoter for tick-crossing accuracy.
 */
import type { V3PoolState } from '../state/types.js';

const Q96 = 2n ** 96n;
const Q192 = 2n ** 192n;

/**
 * Compute V3 quote locally (zero-slippage approximation)
 * 
 * @param amountIn - Input amount in raw units
 * @param sqrtPriceX96 - Current sqrt price
 * @param isToken0ToToken1 - Direction of swap
 * @param feePpm - Fee in parts per million (e.g., 500 = 0.05%)
 * @returns Output amount in raw units
 */
export function computeV3Quote(
  amountIn: bigint,
  sqrtPriceX96: bigint,
  isToken0ToToken1: boolean,
  feePpm: number
): bigint {
  if (amountIn === 0n || sqrtPriceX96 === 0n) return 0n;
  
  // Apply fee to input amount
  // V3 fees are in PPM (parts per million): 500 = 0.05%, 3000 = 0.3%
  const feeMultiplier = 1000000 - feePpm;
  const amountInAfterFee = (amountIn * BigInt(feeMultiplier)) / 1000000n;
  
  // price = (sqrtPriceX96)^2 / 2^192
  const sqrtPriceSquared = sqrtPriceX96 * sqrtPriceX96;
  
  // Use floating point for large number handling
  const amountInFloat = Number(amountInAfterFee);
  const priceFloat = Number(sqrtPriceSquared) / Number(Q192);
  
  if (isToken0ToToken1) {
    // Selling token0 for token1
    // amountOut = amountIn * price
    return BigInt(Math.floor(amountInFloat * priceFloat));
  } else {
    // Selling token1 for token0
    // amountOut = amountIn / price
    if (priceFloat === 0) return 0n;
    return BigInt(Math.floor(amountInFloat / priceFloat));
  }
}

/**
 * Quote V3/Algebra pool swap
 * 
 * @param state - Pool state
 * @param tokenIn - Input token address
 * @param token0 - Token0 address of the pool
 * @param amountIn - Input amount
 * @returns Output amount
 */
export function quoteV3(
  state: V3PoolState,
  tokenIn: string,
  token0: string,
  amountIn: bigint
): bigint {
  const isToken0In = tokenIn.toLowerCase() === token0.toLowerCase();
  return computeV3Quote(amountIn, state.sqrtPriceX96, isToken0In, state.fee);
}

/**
 * Get effective price from V3 pool state (token1/token0)
 * 
 * @param sqrtPriceX96 - Current sqrt price
 * @param decimals0 - Decimals of token0
 * @param decimals1 - Decimals of token1
 * @returns Price as token1 per token0 (human-readable)
 */
export function getV3Price(
  sqrtPriceX96: bigint,
  decimals0: number,
  decimals1: number
): number {
  if (sqrtPriceX96 === 0n) return 0;
  
  // price_raw = (sqrtPriceX96 / 2^96)^2
  const sqrtPriceFloat = Number(sqrtPriceX96) / Number(Q96);
  const priceRaw = sqrtPriceFloat * sqrtPriceFloat;
  
  // Adjust for decimals: price_human = price_raw * (10^decimals0 / 10^decimals1)
  const decimalAdjustment = 10 ** (decimals0 - decimals1);
  
  return priceRaw * decimalAdjustment;
}

/**
 * Estimate price impact for V3 swap (without tick crossing)
 * 
 * For accurate impact with tick crossings, use on-chain quoter.
 * This is a rough estimate assuming no tick crossings.
 * 
 * @param amountIn - Input amount
 * @param liquidity - Current liquidity
 * @param sqrtPriceX96 - Current sqrt price
 * @param isToken0ToToken1 - Direction
 * @param feePpm - Fee in PPM
 * @returns Estimated price impact in basis points
 */
export function estimateV3PriceImpact(
  amountIn: bigint,
  liquidity: bigint,
  sqrtPriceX96: bigint,
  isToken0ToToken1: boolean,
  feePpm: number
): number {
  if (liquidity === 0n) return 10000; // 100% impact
  
  // Simplified impact estimation based on liquidity
  // Real impact depends on tick distribution
  const amountInFloat = Number(amountIn);
  const liquidityFloat = Number(liquidity);
  const priceFloat = Number(sqrtPriceX96 * sqrtPriceX96) / Number(Q192);
  
  // Rough estimate: impact ≈ amountIn / (2 * liquidity * sqrtPrice)
  let impact: number;
  if (isToken0ToToken1) {
    impact = amountInFloat / (2 * liquidityFloat * Math.sqrt(priceFloat));
  } else {
    impact = amountInFloat * Math.sqrt(priceFloat) / (2 * liquidityFloat);
  }
  
  return Math.min(Math.round(impact * 10000), 10000); // Cap at 100%
}

/**
 * Convert tick to price
 * 
 * @param tick - Pool tick
 * @param decimals0 - Decimals of token0
 * @param decimals1 - Decimals of token1
 * @returns Price as token1 per token0
 */
export function tickToPrice(
  tick: number,
  decimals0: number,
  decimals1: number
): number {
  // price = 1.0001^tick * (10^decimals0 / 10^decimals1)
  const priceRaw = Math.pow(1.0001, tick);
  const decimalAdjustment = 10 ** (decimals0 - decimals1);
  return priceRaw * decimalAdjustment;
}

