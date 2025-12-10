export * from "./types.js";
export * from "./erc20.js";
export * from "./routerProfile.js";
export * from "./encodingV3.js";
export * from "./client.js";
export * from "./quoter.js";
export * from "./poolChecks.js";
export * from "./hypercoreAdapter.js";
// Dex module exports (new system) - using explicit exports to avoid naming conflicts
export type {
  DexFamily,
  Address as DexAddress,
  V3RouterVariant,
  V3QuoterOrder,
  RouterProfile as DexRouterProfile,
  QuoteParamsSingle,
  QuoteResult as DexQuoteResult,
  EncodeParamsSingle,
  EncodedSwap,
  DexAdapter
} from "./dex/types.js";
export { getProfileByKey, ROUTER_PROFILES } from "./dex/registry.js";
export { getLockedProfile, setLockedProfile, clearProfileLock } from "./dex/profileLock.js";
export { applySlippage as applySlippageDex, RISK, DEFAULT_DEADLINE_SEC, DEFAULT_SLIPPAGE_BPS, applySlippageOut } from "./dex/policy.js";
export { adapterFromProfile, getExecutionAdapter } from "./dex/utils.js";
export { makeEvmAdapter } from "./dex/adapterFactory.js";
export { makeURStrategy } from "./dex/ur/strategy.js";
export type { URExecPlan, URStrategy } from "./dex/ur/types.js";
export type { SwapSide, SwapPlan, SwapQuote, SwapResult, IEvmSwapAdapter } from "./types.js";
export * from "./hypercoreBridgeAdapter.js";
// Classifier module exports
export type { Family, PoolTraits } from "./classifier/types.js";
export { classifyPool } from "./classifier/index.js";
export { fetchPairsByToken, fetchPairLatest } from "./classifier/dexscreen.js";
export { makeProbeClient, tryV3, tryAlgebra, trySolidly, tryV2 } from "./classifier/probes.js";

