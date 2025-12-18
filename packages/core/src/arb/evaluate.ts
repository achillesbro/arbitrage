/**
 * Arbitrage Evaluation - computes round-trip profit at specific sizes
 * 
 * Evaluates arbitrage opportunities by:
 * 1. Computing quotes at multiple notional sizes
 * 2. Calculating round-trip profit (buy in pool A, sell in pool B)
 * 3. Accounting for fees and gas
 */
import type { Address } from 'viem';
import type { PoolMeta, PoolState } from '../state/types.js';
import type { PairGroup, IndexedPool } from './pairIndex.js';
import { quoteExactIn, getFeeBps, hasLiquidity } from '../quote/facade.js';

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

/** Default notional sizes in USD */
export const DEFAULT_NOTIONALS_USD = [50, 100, 250, 500];

/** Estimated gas cost per swap leg in USD (HyperEVM typically <$0.01, set to 0.01 for safety margin) */
export const DEFAULT_GAS_COST_USD = 0.01;

/** Minimum net profit in bps to consider an opportunity */
export const DEFAULT_MIN_PROFIT_BPS = 5;

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Quote at a specific notional size
 */
export interface SizeQuote {
  notionalUsd: number;
  amountIn: bigint;
  amountOut: bigint;
  priceImpactBps: number;
  effectivePrice: number;
}

/**
 * Arbitrage opportunity candidate
 */
export interface ArbEvalCandidate {
  /** Timestamp of evaluation */
  ts: number;
  /** Canonical pair key */
  pairKey: string;
  /** Buy leg (lower price) */
  buy: {
    pool: Address;
    dexId: string;
    tokenIn: Address;
    tokenOut: Address;
    fee: number;
  };
  /** Sell leg (higher price) */
  sell: {
    pool: Address;
    dexId: string;
    tokenIn: Address;
    tokenOut: Address;
    fee: number;
  };
  /** Notional size in USD */
  notionalUsd: number;
  /** Input amount (raw units) */
  amountIn: string;
  /** Expected output after sell (raw units) */
  expectedOut: string;
  /** Net profit in USD */
  netProfitUsd: number;
  /** Net profit in basis points */
  netProfitBps: number;
  /** Estimated gas cost in USD */
  gasUsd: number;
  /** Price spread in bps (before fees) */
  spreadBps: number;
  /** Combined fee in bps */
  totalFeeBps: number;
  /** Assumptions used */
  assumptions: {
    block?: number;
    timestamp: number;
    gasCostUsd: number;
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// QUOTE HELPERS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Convert USD notional to token amount
 * 
 * @param notionalUsd - Notional size in USD
 * @param tokenPriceUsd - Token price in USD
 * @param decimals - Token decimals
 * @returns Amount in raw units
 */
export function usdToTokenAmount(
  notionalUsd: number,
  tokenPriceUsd: number,
  decimals: number
): bigint {
  if (tokenPriceUsd <= 0) return 0n;
  const tokenAmount = notionalUsd / tokenPriceUsd;
  return BigInt(Math.floor(tokenAmount * (10 ** decimals)));
}

/**
 * Compute quote for a pool at given input amount
 */
function computePoolQuote(
  pool: IndexedPool,
  tokenIn: Address,
  amountIn: bigint,
  verbose: boolean = false
): { amountOut: bigint; priceImpactBps: number; effectivePrice: number } | null {
  // Check liquidity
  const isToken0In = tokenIn.toLowerCase() === pool.meta.token0.toLowerCase();
  if (!hasLiquidity(pool.state, amountIn, isToken0In)) {
    if (verbose) {
      console.log(`      [no-liq] ${pool.meta.address.slice(0, 10)}... family=${pool.state.family}`);
    }
    return null;
  }
  
  const result = quoteExactIn(pool.meta, pool.state, tokenIn, amountIn);
  return result;
}

// ═══════════════════════════════════════════════════════════════════════════════
// EVALUATION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Evaluate arbitrage between two pools in a pair group
 * 
 * @param poolA - First pool (potential buy)
 * @param poolB - Second pool (potential sell)
 * @param group - Pair group containing both pools
 * @param notionalUsd - Trade size in USD
 * @param tokenAPriceUsd - Price of tokenA in USD
 * @param gasCostUsd - Gas cost per leg in USD
 * @returns ArbCandidate if profitable, null otherwise
 */
export function evaluatePoolPair(
  poolA: IndexedPool,
  poolB: IndexedPool,
  group: PairGroup,
  notionalUsd: number,
  tokenAPriceUsd: number,
  gasCostUsd: number = DEFAULT_GAS_COST_USD,
  minProfitBps: number = DEFAULT_MIN_PROFIT_BPS,
  verbose: boolean = false
): ArbEvalCandidate | null {
  const timestamp = Date.now();
  
  // Convert notional to tokenA amount
  const amountIn = usdToTokenAmount(notionalUsd, tokenAPriceUsd, group.decimalsA);
  if (amountIn === 0n) {
    if (verbose) console.log(`    [fail] amountIn=0 for $${notionalUsd}`);
    return null;
  }
  
  // Direction: buy tokenA with tokenB, then sell tokenA for tokenB
  // Buy in pool with lower tokenA price (more tokenA per tokenB)
  // Sell in pool with higher tokenA price (more tokenB per tokenA)
  
  // Get tokenIn/tokenOut based on canonical order
  // We're trading A -> B in buy pool, B -> A in sell pool... wait, that's backwards
  // Let's think: we want to profit from price difference
  // If pool A has lower price for tokenA (cheaper), buy tokenA there
  // If pool B has higher price for tokenA (more expensive), sell tokenA there
  
  // Actually, for a simple 2-leg arb:
  // Leg 1: tokenA -> tokenB in pool with higher A/B price (sell A high)
  // Leg 2: tokenB -> tokenA in pool with lower A/B price (buy A low)
  // Net result: end up with more tokenA than started
  
  // OR equivalently:
  // Start with tokenA
  // Leg 1: A -> B in poolX
  // Leg 2: B -> A in poolY
  // Profit if: amountOut(leg2) > amountIn(leg1)
  
  // Get tokenA address based on canonical order
  const tokenA = group.tokenA;
  const tokenB = group.tokenB;
  
  // Quote A -> B in pool A
  const quoteAtoB_A = computePoolQuote(poolA, tokenA, amountIn, verbose);
  if (!quoteAtoB_A || quoteAtoB_A.amountOut === 0n) {
    return null;
  }
  
  // Quote B -> A in pool B using output from first leg
  const quoteBtoA_B = computePoolQuote(poolB, tokenB, quoteAtoB_A.amountOut, verbose);
  if (!quoteBtoA_B || quoteBtoA_B.amountOut === 0n) {
    return null;
  }
  
  // Calculate profit (in tokenA)
  const profitTokenA = quoteBtoA_B.amountOut - amountIn;
  const profitUsd = (Number(profitTokenA) / (10 ** group.decimalsA)) * tokenAPriceUsd;
  
  // Calculate fees
  const feeA = getFeeBps(poolA.state);
  const feeB = getFeeBps(poolB.state);
  const totalFeeBps = feeA + feeB;
  
  // Calculate spread (before fees)
  // Spread = (priceA - priceB) / priceB where priceA > priceB
  const priceA = quoteAtoB_A.effectivePrice; // B per A
  const priceB = 1 / quoteBtoA_B.effectivePrice; // B per A (inverted from A per B)
  const spreadBps = priceB > 0 ? ((priceA - priceB) / priceB) * 10000 : 0;
  
  // Net profit after gas
  const totalGasUsd = gasCostUsd * 2; // Two legs
  const netProfitUsd = profitUsd - totalGasUsd;
  const netProfitBps = notionalUsd > 0 ? (netProfitUsd / notionalUsd) * 10000 : 0;
  
  // Only return if profitable
  if (netProfitBps < minProfitBps) {
    // Try reverse direction
    return evaluatePoolPairReverse(poolA, poolB, group, notionalUsd, tokenAPriceUsd, gasCostUsd, minProfitBps, verbose);
  }
  
  // For the output, we need to express amountIn in terms of buy.tokenIn
  // Trade flow: start with tokenA -> swap A->B in poolA -> swap B->A in poolB
  // The output structure is:
  //   buy: B->A in poolB (buy tokenA with tokenB)
  //   sell: A->B in poolA (sell tokenA for tokenB)
  // Executor runs: buy first, then sell
  // So buy.tokenIn should be tokenB (WHYPE), and amountIn should be in tokenB units
  // We need to convert: how much tokenB to get the initial tokenA amount?
  // Actually, the trade is: tokenA -> poolA -> tokenB -> poolB -> tokenA (profit)
  // But output shows: buy (B->A in poolB), sell (A->B in poolA)
  // The executor will do: buy first (B->A), then sell (A->B)
  // That's backwards from the computed flow!
  // 
  // FIX: Swap buy/sell so executor runs in correct order:
  //   buy = first leg (A->B in poolA) - we're "buying" tokenB
  //   sell = second leg (B->A in poolB) - we're "selling" tokenB back
  
  return {
    ts: timestamp,
    pairKey: group.key,
    buy: {
      pool: poolA.meta.address,
      dexId: poolA.meta.dexId ?? 'unknown',
      tokenIn: tokenA,
      tokenOut: tokenB,
      fee: feeA,
    },
    sell: {
      pool: poolB.meta.address,
      dexId: poolB.meta.dexId ?? 'unknown',
      tokenIn: tokenB,
      tokenOut: tokenA,
      fee: feeB,
    },
    notionalUsd,
    amountIn: amountIn.toString(),  // Now correctly in tokenA (buy.tokenIn) units
    expectedOut: quoteBtoA_B.amountOut.toString(),
    netProfitUsd,
    netProfitBps,
    gasUsd: totalGasUsd,
    spreadBps,
    totalFeeBps,
    assumptions: {
      timestamp,
      gasCostUsd,
    },
  };
}

/**
 * Evaluate reverse direction (B sells first, A buys)
 */
function evaluatePoolPairReverse(
  poolA: IndexedPool,
  poolB: IndexedPool,
  group: PairGroup,
  notionalUsd: number,
  tokenAPriceUsd: number,
  gasCostUsd: number,
  minProfitBps: number,
  verbose: boolean = false
): ArbEvalCandidate | null {
  const timestamp = Date.now();
  
  const amountIn = usdToTokenAmount(notionalUsd, tokenAPriceUsd, group.decimalsA);
  if (amountIn === 0n) return null;
  
  const tokenA = group.tokenA;
  const tokenB = group.tokenB;
  
  // Quote A -> B in pool B
  const quoteAtoB_B = computePoolQuote(poolB, tokenA, amountIn, verbose);
  if (!quoteAtoB_B || quoteAtoB_B.amountOut === 0n) return null;
  
  // Quote B -> A in pool A using output from first leg
  const quoteBtoA_A = computePoolQuote(poolA, tokenB, quoteAtoB_B.amountOut, verbose);
  if (!quoteBtoA_A || quoteBtoA_A.amountOut === 0n) return null;
  
  // Calculate profit
  const profitTokenA = quoteBtoA_A.amountOut - amountIn;
  const profitUsd = (Number(profitTokenA) / (10 ** group.decimalsA)) * tokenAPriceUsd;
  
  const feeA = getFeeBps(poolA.state);
  const feeB = getFeeBps(poolB.state);
  const totalFeeBps = feeA + feeB;
  
  const priceB = quoteAtoB_B.effectivePrice;
  const priceA = 1 / quoteBtoA_A.effectivePrice;
  const spreadBps = priceA > 0 ? ((priceB - priceA) / priceA) * 10000 : 0;
  
  const totalGasUsd = gasCostUsd * 2;
  const netProfitUsd = profitUsd - totalGasUsd;
  const netProfitBps = notionalUsd > 0 ? (netProfitUsd / notionalUsd) * 10000 : 0;
  
  if (netProfitBps < minProfitBps) return null;
  
  // FIX: Same as evaluatePoolPair - align buy/sell with execution order
  // Trade flow: tokenA -> poolB (A->B) -> poolA (B->A) -> tokenA (profit)
  // buy = first leg (A->B in poolB)
  // sell = second leg (B->A in poolA)
  
  return {
    ts: timestamp,
    pairKey: group.key,
    buy: {
      pool: poolB.meta.address,
      dexId: poolB.meta.dexId ?? 'unknown',
      tokenIn: tokenA,
      tokenOut: tokenB,
      fee: feeB,
    },
    sell: {
      pool: poolA.meta.address,
      dexId: poolA.meta.dexId ?? 'unknown',
      tokenIn: tokenB,
      tokenOut: tokenA,
      fee: feeA,
    },
    notionalUsd,
    amountIn: amountIn.toString(),  // Now correctly in tokenA (buy.tokenIn) units
    expectedOut: quoteBtoA_A.amountOut.toString(),
    netProfitUsd,
    netProfitBps,
    gasUsd: totalGasUsd,
    spreadBps,
    totalFeeBps,
    assumptions: {
      timestamp,
      gasCostUsd,
    },
  };
}

/**
 * Evaluate all pool pairs in a group at multiple notional sizes
 */
export function evaluatePairGroup(
  group: PairGroup,
  tokenAPriceUsd: number,
  notionals: number[] = DEFAULT_NOTIONALS_USD,
  gasCostUsd: number = DEFAULT_GAS_COST_USD,
  minProfitBps: number = DEFAULT_MIN_PROFIT_BPS,
  verbose: boolean = false
): ArbEvalCandidate[] {
  const candidates: ArbEvalCandidate[] = [];
  
  // Compare all pool pairs
  for (let i = 0; i < group.pools.length; i++) {
    for (let j = i + 1; j < group.pools.length; j++) {
      const poolA = group.pools[i];
      const poolB = group.pools[j];
      
      // Evaluate at each notional size
      for (const notional of notionals) {
        const candidate = evaluatePoolPair(poolA, poolB, group, notional, tokenAPriceUsd, gasCostUsd, minProfitBps, verbose);
        if (candidate) {
          candidates.push(candidate);
        }
      }
    }
  }
  
  return candidates;
}

/**
 * Evaluate all arbitrageable pairs
 */
export function evaluateAllPairs(
  groups: PairGroup[],
  tokenPrices: Map<Address, number>,
  notionals: number[] = DEFAULT_NOTIONALS_USD,
  gasCostUsd: number = DEFAULT_GAS_COST_USD,
  minProfitBps: number = DEFAULT_MIN_PROFIT_BPS,
  verbose: boolean = false
): ArbEvalCandidate[] {
  const allCandidates: ArbEvalCandidate[] = [];
  
  for (const group of groups) {
    // Get tokenA price
    const tokenAPrice = tokenPrices.get(group.tokenA.toLowerCase() as Address) ?? 
                        tokenPrices.get(group.tokenA);
    
    if (!tokenAPrice || tokenAPrice <= 0) {
      if (verbose) console.log(`  [skip] ${group.key}: no tokenA price`);
      continue;
    }
    
    const candidates = evaluatePairGroup(group, tokenAPrice, notionals, gasCostUsd, minProfitBps, verbose);
    allCandidates.push(...candidates);
  }
  
  return allCandidates;
}

