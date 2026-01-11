/**
 * Local quote functions for fast screening (no RPC calls)
 * 
 * Uses spot math from sqrtPriceX96/reserves with conservative haircuts
 * to quickly filter candidates before expensive on-chain quoter calls.
 */

import type { Address } from '../dex/types.js';

// Q96 = 2^96, Q192 = 2^192
const Q96 = 2n ** 96n;
const Q192 = 2n ** 192n;

export interface LocalQuoteParams {
  amountIn: bigint;
  sqrtPriceX96: bigint;
  zeroForOne: boolean; // true if token0 -> token1, false if token1 -> token0
  feeBps?: number; // Fee in basis points (e.g. 100 = 1%)
  haircutBps?: number; // Conservative haircut in basis points (default 0 = 0%)
}

/**
 * Quote V3/UniV3 spot price (exact input, no price impact)
 * 
 * Formula:
 * - priceX192 = sqrtPriceX96^2
 * - if zeroForOne: amountOut = amountIn * priceX192 / Q192
 * - else: amountOut = amountIn * Q192 / priceX192
 * 
 * Then apply fee and haircut for conservatism.
 */
export function quoteV3SpotExactIn(params: LocalQuoteParams): bigint {
  const { amountIn, sqrtPriceX96, zeroForOne, feeBps = 0, haircutBps = 0 } = params;

  if (amountIn === 0n || sqrtPriceX96 === 0n) {
    return 0n;
  }

  // Compute sqrtPriceX96^2 (no division yet to avoid truncation)
  const sqrtP2 = sqrtPriceX96 * sqrtPriceX96;

  let amountOut: bigint;
  if (zeroForOne) {
    // token0 -> token1: amountOut = amountIn * (sqrtPriceX96^2 / Q96^2)
    // Multiply first, divide last: amountOut = (amountIn * sqrtPriceX96^2) / Q192
    amountOut = (amountIn * sqrtP2) / Q192;
  } else {
    // token1 -> token0: amountOut = amountIn * (Q96^2 / sqrtPriceX96^2)
    // Protect against division by zero
    if (sqrtP2 === 0n) {
      return 0n;
    }
    // Multiply first, divide last: amountOut = (amountIn * Q192) / sqrtPriceX96^2
    amountOut = (amountIn * Q192) / sqrtP2;
  }

  // Apply fee (if provided)
  let afterFee = amountOut;
  if (feeBps > 0) {
    // feeBps is in basis points (10000 = 100%)
    // afterFee = amountOut * (10000 - feeBps) / 10000
    afterFee = (amountOut * BigInt(10000 - feeBps)) / 10000n;
  }

  // Apply conservative haircut (underestimate output)
  // haircutBps is in basis points (200 = 2%)
  // final = afterFee * (10000 - haircutBps) / 10000
  const final = (afterFee * BigInt(10000 - haircutBps)) / 10000n;

  return final;
}

/**
 * Quote Algebra spot price (exact input, no price impact)
 * 
 * Algebra uses the same sqrtPriceX96 format as UniV3, so we can reuse the same math.
 */
export function quoteAlgebraSpotExactIn(params: LocalQuoteParams): bigint {
  // Algebra uses same Q96 math as UniV3
  return quoteV3SpotExactIn(params);
}

/**
 * Quote UniV2 spot price (exact input, no price impact)
 * 
 * Formula:
 * - amountOut = (amountIn * reserveOut) / (reserveIn + amountIn)
 * 
 * Then apply fee and haircut.
 */
export function quoteV2SpotExactIn(params: {
  amountIn: bigint;
  reserveIn: bigint;
  reserveOut: bigint;
  feeBps?: number;
  haircutBps?: number;
}): bigint {
  const { amountIn, reserveIn, reserveOut, feeBps = 30, haircutBps = 0 } = params;

  if (amountIn === 0n || reserveIn === 0n || reserveOut === 0n) {
    return 0n;
  }

  // Constant product formula: amountOut = (amountIn * reserveOut) / (reserveIn + amountIn)
  // But we need to account for fee: amountInWithFee = amountIn * (10000 - feeBps) / 10000
  const amountInWithFee = (amountIn * BigInt(10000 - feeBps)) / 10000n;
  const numerator = amountInWithFee * reserveOut;
  const denominator = reserveIn + amountInWithFee;
  const amountOut = numerator / denominator;

  // Apply conservative haircut
  const final = (amountOut * BigInt(10000 - haircutBps)) / 10000n;

  return final;
}

