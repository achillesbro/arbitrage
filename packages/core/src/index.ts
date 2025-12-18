export * from "./types.js";
export * from "./erc20.js";
export * from "./routerProfile.js";
export * from "./encodingV3.js";
export * from "./client.js";
export * from "./quoter.js";
export * from "./poolChecks.js";
// State module - batched pool state reading
export * from "./state/index.js";
// Quote module - local quote computation
export * from "./quote/index.js";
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
export { getProfileByKey, ROUTER_PROFILES, getAllRouterAddresses } from "./dex/registry.js";
export { getLockedProfile, setLockedProfile, clearProfileLock } from "./dex/profileLock.js";
export { getPoolMetadata, setPoolMetadata, hasPoolMetadata } from "./dex/poolMetadataCache.js";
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
export { 
  fetchPairsByToken, 
  fetchPairLatest, 
  searchPools, 
  fetchPairsByAddresses,
  getPairPriceUsd,
  getPairTvlUsd,
  getPairVol24hUsd,
} from "./classifier/dexscreen.js";
export type { DexScreenerPair, PoolDiscoveryFilter } from "./classifier/dexscreen.js";
export { makeProbeClient, tryV3, tryAlgebra, trySolidly, tryV2 } from "./classifier/probes.js";
// EVM helpers
export { ensureApproval, trySimulate } from "./evm/helpers.js";
export { waitForTxWs, WsConfirmClient } from "./evm/wsConfirm.js";
export { getArbContractAddress, DEFAULT_HYPEREVM_ARB_CONTRACT } from "./evm/arbContract.js";
export { isContractApprovalCached, isContractApprovedForAllRouters, cacheContractApproval, clearContractApprovalCache } from "./evm/contractApprovalCache.js";
export { getTokenMetadata, setTokenMetadata, hasTokenMetadata, getTokensMetadata, setTokensMetadata } from "./evm/tokenMetadataCache.js";
export { isRouterWhitelistedCached, areRoutersWhitelistedCached, cacheRouterWhitelist, cacheRoutersWhitelist, clearRouterWhitelistCache } from "./evm/routerWhitelistCache.js";
export type { WsConfirmOptions, WsConfirmResult } from "./evm/wsConfirm.js";
export { TOPIC0_SWAP_V2, TOPIC0_SWAP_V3, TOPIC0_SWAP_ALGEBRA, SWAP_TOPIC0S } from "./evm/swapTopics.js";
export { buildSwapCallFromProfile } from "./exec/buildAdapterStep.js";
export type { EncodedCall } from "./exec/buildAdapterStep.js";
// Approval cache
export { 
  isApprovalCached, 
  cacheApproval, 
  getCachedSpenders, 
  clearApprovalCache,
  preApproveToken,
  needsApproval 
} from "./evm/approvalCache.js";
// Arbitrage helpers
export {
  encodeV3SwapTuple,
  encodeV3SwapFlat,
  encodeV2Swap,
  encodeAlgebraSwap,
  encodeSolidlySwap,
  encodeSwapForRouter,
  getRouterType,
  ROUTER_TYPES,
} from "./arb/encodeArbSwap.js";
export type {
  V3SwapParams,
  V2SwapParams,
  AlgebraSwapParams,
  SolidlySwapParams,
  RouterType,
} from "./arb/encodeArbSwap.js";
// Pair indexing and arb evaluation
export {
  makeCanonicalKey,
  parseCanonicalKey,
  buildPairIndex,
  getArbitrageablePairs,
  getUniqueTokens,
  getPairsForToken,
  setTokenSymbol,
  getTokenSymbol,
} from "./arb/pairIndex.js";
export type { IndexedPool, PairGroup } from "./arb/pairIndex.js";
export {
  evaluatePoolPair,
  evaluatePairGroup,
  evaluateAllPairs,
  usdToTokenAmount,
  DEFAULT_NOTIONALS_USD,
  DEFAULT_GAS_COST_USD,
  DEFAULT_MIN_PROFIT_BPS,
} from "./arb/evaluate.js";
export type { SizeQuote, ArbEvalCandidate } from "./arb/evaluate.js";
export type { ArbCandidate, ArbCandidateMode, ArbStep, ArbPlan, SwapLegPlan } from "./types/arbCandidate.js";
export { chooseRefPool } from "./arb/refPool.js";
export { SCANNER_CONFIG } from "./config/scanner.js";
export { executeCandidateFromHype } from "./exec/executeCandidate.js";
export type { ExecuteCandidateOptions, ExecuteCandidateResult } from "./exec/executeCandidate.js";
export { rebuildCandidateAtHypeSize } from "./exec/rebuildCandidate.js";
export type { RebuildOptions } from "./exec/rebuildCandidate.js";
export {
  rankCandidates,
  deduplicateCandidates,
  groupByPair,
  getBestPerNotional,
  formatCandidate,
} from "./arb/rank.js";
export type { RankOptions } from "./arb/rank.js";

