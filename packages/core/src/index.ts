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

