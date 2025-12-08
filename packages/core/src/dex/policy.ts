export const RISK = {
  DEFAULT_SLIPPAGE_BPS: 100,
  MAX_SLIPPAGE_BPS: 500,
};

export function applySlippage(amount: bigint, bps: number = RISK.DEFAULT_SLIPPAGE_BPS): bigint {
  if (bps < 0 || bps >= 10_000) {
    throw new Error("Slippage must be between 0 and 10000 basis points (0-100%)");
  }
  return (amount * BigInt(10_000 - bps)) / 10_000n;
}
