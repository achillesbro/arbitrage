export const EXECUTION_ALLOWED_FAMILIES = new Set(['univ2', 'univ3', 'univ2_solidly', 'algebra']);

// minOut policy
export const MINOUT_REQUIRE_NONZERO = true;
export const SPOT_MINOUT_HAIRCUT_BPS = 150; // 1.50% haircut on spot-derived minOut

// CL-V4 tickSpacing discovery
export const V4_TICK_SPACING_WHITELIST: number[] = [50, 60, 25, 10, 1, 100, 150, 200];
export const TICK_SPACING_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 1 day

// Multicall usage + rate-limiting
export const ENABLE_MULTICALL = true;
export const MAX_INFLIGHT_READS = 4;
export const MIN_BATCH_DELAY_MS = 150;

// Spot quote fallback
export const ENABLE_V3_SPOT_FALLBACK = true;
export const ENABLE_V4_SPOT_FALLBACK = true;

// Haircut in ppm (deducted from spot to be conservative)
export const ALGEBRA_FEE_HAIRCUT_PPM = 8000; // 0.8%

// Fallback fee for Algebra pools when fee cannot be read from pool (in ppm)
export const ALGEBRA_FEE_FALLBACK_PPM = 3000; // 0.3% = 30 bps

// Cache TTL for pool state (ms)
export const ALGEBRA_STATE_TTL_MS = 2_000; // 2s

// Rate limit: max concurrent inflight RPCs for Algebra state reads
export const ALGEBRA_MAX_INFLIGHT = 4;

// Rate limit: minimal delay between batches (ms)
export const ALGEBRA_MIN_DELAY_MS = 150;

// Quote TTL for dynamic-fee profiles (Ramses)
export const MAX_QUOTE_AGE_SECONDS = 10; // Hardened: 10 seconds max quote age

// Legacy slippage constants (for other DEX families)
export const RISK = {
  DEFAULT_SLIPPAGE_BPS: 100,
  MAX_SLIPPAGE_BPS: 500,
};

export function applySlippage(amount: bigint, bps: number = RISK.DEFAULT_SLIPPAGE_BPS): bigint {
  return (amount * BigInt(10_000 - bps)) / 10_000n;
}

// Unified EVM swap policy defaults
export const DEFAULT_DEADLINE_SEC = 60;
export const DEFAULT_SLIPPAGE_BPS = 100;       // 1%
export const MAX_SLIPPAGE_BPS = 500;           // 5% - hard ceiling
export const ENFORCE_NONZERO_MINOUT = true;

export function applySlippageOut(amountOut: bigint, bps: number): bigint {
  const s = BigInt(bps);
  return amountOut - (amountOut * s) / 10_000n;
}
