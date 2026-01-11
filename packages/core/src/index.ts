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
  Address,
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
export { fetchPairsByToken, fetchPairLatest } from "./classifier/dexscreen.js";
export { makeProbeClient, tryV3, tryAlgebra, trySolidly, tryV2 } from "./classifier/probes.js";
// EVM helpers
export { ensureApproval, trySimulate } from "./evm/helpers.js";
export { waitForTxWs, WsConfirmClient } from "./evm/wsConfirm.js";
export { isContractApprovalCached, isContractApprovedForAllRouters, cacheContractApproval, clearContractApprovalCache } from "./evm/contractApprovalCache.js";
export { getTokenMetadata, setTokenMetadata, hasTokenMetadata, getTokensMetadata, setTokensMetadata } from "./evm/tokenMetadataCache.js";
export { isRouterWhitelistedCached, areRoutersWhitelistedCached, cacheRouterWhitelist, cacheRoutersWhitelist, clearRouterWhitelistCache } from "./evm/routerWhitelistCache.js";
export type { WsConfirmOptions, WsConfirmResult } from "./evm/wsConfirm.js";
export { BlockClock } from "./evm/blockClock.js";
export type { BlockClockMode, BlockTick, BlockClockOptions, BlockClockState } from "./evm/blockClock.js";
export { WsRpcClient } from "./evm/wsRpcClient.js";
export { PoolStateStore } from "./evm/poolStateStore.js";
export type { PoolId, PoolFamily, PoolStateKind, PoolConfig, PoolState, PoolStateStoreOptions, PoolStateStoreState, PoolMetrics } from "./evm/poolStateStore.js";
export { ArbDetector } from "./arb/arbDetector.js";
export type { PoolRef, PoolSnapshot, Candidate, ConfirmedCandidate, ArbDetectorOptions, ArbDetectorState, KntqPoolInput, QuoteOk, QuoteErr, QuoteRes, QuoteFailSample, BestCandidateDetail } from "./arb/arbDetector.js";
export { WhypeDetector } from "./arb/whypeDetector.js";
export type { WhypeDetectorConfig, WhypePoolInput, WhypeDetectorState, BestCandidate as WhypeBestCandidate, ConfirmedCandidate as WhypeConfirmedCandidate } from "./arb/whypeDetector.js";
export { quoteV3SpotExactIn, quoteAlgebraSpotExactIn, quoteV2SpotExactIn } from "./arb/localQuote.js";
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
export { buildSwapCallFromProfile } from "./arb/buildSwapCall.js";
export type { BuildSwapCallParams, BuildSwapCallResult } from "./arb/buildSwapCall.js";
export { loadQuarantine, isQuarantined, markQuarantined, resetQuarantine } from "./cache/quarantine.js";
export type { QuarantineEntry } from "./cache/quarantine.js";
export type { ArbCandidateV1Shell } from "./types/arbCandidateV1.js";
export { ArbCandidateV1ShellSchema } from "./types/arbCandidateV1.js";
export { loadAllTraits } from "./classifier/cache.js";
export { WHYPE, CHAIN_ID_HYPEREVM } from "./evm/addresses.js";

