export const CORE_STABLES = ["USDH", "USDC", "USDT0", "USDe"] as const;

export type CoreStable = typeof CORE_STABLES[number];

export const CORE_STABLE_SET = new Set<string>(CORE_STABLES);
