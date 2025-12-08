export * from "./types.js";
export * from "./erc20.js";
export * from "./routerProfile.js";
export * from "./encodingV3.js";
export * from "./client.js";
export * from "./quoter.js";
export * from "./poolChecks.js";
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
export { applySlippage as applySlippageDex, RISK } from "./dex/policy.js";
export { adapterFromProfile } from "./dex/utils.js";
// Classifier module exports
export type { Family, PoolTraits } from "./classifier/types.js";
export { classifyPool } from "./classifier/index.js";
export { fetchPairsByToken, fetchPairLatest } from "./classifier/dexscreen.js";
export { makeProbeClient, tryV3, tryAlgebra, trySolidly, tryV2 } from "./classifier/probes.js";

