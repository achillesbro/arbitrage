export const SCANNER_CONFIG = {
  // Loop A distortion guard
  maxDistortionBpsDefault: 10,

  // Per-leg slippage bps used to compute minOuts embedded in calldata (Option A)
  leg1SlippageBpsDefault: 10,
  leg2SlippageBpsDefault: 10,

  // Profit guard used when producing candidates (USD -> token units)
  minProfitUsdDefault: 0.05,

  // Candidate deadline defaults
  loopADeadlineSec: 60,
  loopBDeadlineSec: 10,

  // Loop B tiny evaluation sizes (USD)
  loopBTinyNotionalsUsd: [10, 25, 50],

  // Loop B ref-pool refresh
  refPoolRefreshSec: 300,

  // Loop B execution guard (don’t spam)
  maxExecPerMinute: 6,
};


