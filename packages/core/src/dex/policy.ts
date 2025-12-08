// Algebra execution disabled for now (quote-only)
export const EXECUTION_ALLOWED_FAMILIES = new Set(['univ2', 'univ3']);

// Haircut in ppm (deducted from spot to be conservative)
export const ALGEBRA_FEE_HAIRCUT_PPM = 8000; // 0.8%

// Cache TTL for pool state (ms)
export const ALGEBRA_STATE_TTL_MS = 2_000; // 2s

// Rate limit: max concurrent inflight RPCs for Algebra state reads
export const ALGEBRA_MAX_INFLIGHT = 4;

// Rate limit: minimal delay between batches (ms)
export const ALGEBRA_MIN_DELAY_MS = 150;

// Use viem multicall for reads
export const ENABLE_MULTICALL = true;

// Legacy slippage constants (for other DEX families)
export const RISK = {
  DEFAULT_SLIPPAGE_BPS: 100,
  MAX_SLIPPAGE_BPS: 500,
};

export function applySlippage(amount: bigint, bps: number = RISK.DEFAULT_SLIPPAGE_BPS): bigint {
  return (amount * BigInt(10_000 - bps)) / 10_000n;
}
