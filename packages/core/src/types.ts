import type { Address } from "viem";

export type RouterKind = 'univ3' | 'univ3_router01' | 'multicall02' | 'v2' | 'algebra';
export type SpenderKind = 'router' | 'permit2' | 'both';

export interface RouterProfile {
  address: Address;
  factory: Address;
  routerKind: RouterKind;
  spender: SpenderKind;
  selectorOverride?: `0x${string}`;      // e.g. Router01 exactInputSingle
  paramOrder?: 'standard' | 'router01';  // tuple vs flat with deadline position
  wrapInMulticall?: boolean;
  usesPath?: boolean;                    // for exactInput(path)
  codeHash?: `0x${string}`;              // expected hash (optional)
  trustProxy?: boolean;
  allowedHashes?: `0x${string}`[];
}

export interface V3SwapParams {
  tokenIn: Address;
  tokenOut: Address;
  fee: number; // uint24
  recipient: Address;
  deadline: bigint;
  amountIn: bigint;
  amountOutMinimum: bigint;
  sqrtPriceLimitX96: bigint; // 0 if none
  poolAddress: Address;
}

export interface BuildResult {
  calldata: `0x${string}`;
  selector: `0x${string}`;
}

export interface ICoreMarketData {
  bestBidAsk(baseSym: string, quoteSym: string): Promise<{ bidPx: number; askPx: number; midPx: number }>;
}

export interface ICoreOrderExecutor {
  placeIOC(p: { 
    baseSym: string; 
    quoteSym: string; 
    side: "buy" | "sell"; 
    limitPx?: number;  // Optional: if not provided, will use market price
    sz?: number;       // Optional: if not provided, will calculate from quoteAmount
    quoteAmount?: number; // Optional: quote currency amount (for auto-sizing)
    ensureMinValue?: boolean; // Default: true, ensures order meets $10 minimum
  }): Promise<{ ok: boolean; orderId?: string; err?: string }>;
  waitFill(orderId: string, timeoutMs?: number): Promise<{ filledSz: number; avgPx: number } | null>;
  cancel(p: { assetId: number; orderId: string }): Promise<void>;
}

export interface IBridgeAdapter {
  coreToEvm(p: { tokenSym: string; amount: number }): Promise<{ txHash: string }>;
  evmToCore?(p: { tokenSym?: string; evmToken?: `0x${string}`; amountHuman: string }): Promise<{ txHash?: `0x${string}`; note?: string }>;
}

// -------- UNIFIED EVM SWAP INTERFACE --------

export type SwapSide = 'exactIn' | 'exactOut';

export type SwapPlan = {
  familyKey: string;               // e.g. 'hyperswap_v3', 'kittenswap_algebra', 'ramses_v3', 'ultrasolid_v2'
  pool: `0x${string}`;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amount: bigint;                  // exactIn: amountIn, exactOut: amountOut
  side: SwapSide;                  // default 'exactIn'
  recipient: `0x${string}`;
  // optional hints/overrides:
  fee?: number;                    // v3 fee-tiered
  tickSpacing?: number;            // v4/tick variant
  deadlineSec?: number;            // e.g. 60
  slippageBps?: number;            // default from policy
  allowSpotFallback?: boolean;     // default from policy
  // fast mode flags (skip redundant checks for known-good swaps):
  skipFactoryValidation?: boolean; // skip factory.getPool() check (use if profile is locked)
  skipApprovalCheck?: boolean;     // skip allowance check (use if pre-approved)
  skipSimulation?: boolean;        // skip eth_call simulation (use with caution)
  // pre-fetched execution hints (from daemon, saves RPC calls):
  prefetchedNonce?: number;        // use instead of fetching from chain
  prefetchedGasPrice?: bigint;     // maxFeePerGas (EIP-1559)
  prefetchedPriorityFee?: bigint;  // maxPriorityFeePerGas (EIP-1559)
};

export type SwapQuote = {
  amountIn: bigint;
  amountOut: bigint;
  minOut: bigint;                  // enforced non-zero
  method: string;                  // 'quoter_v2_single' | 'router_sim' | 'spot'
  aux?: Record<string, unknown>;
};

export type SwapResult = {
  txHash: `0x${string}`;
  to: `0x${string}`;
  calldata: `0x${string}`;
};

export interface IEvmSwapAdapter {
  classify(pool: `0x${string}`): Promise<{ ok: boolean; traits?: any }>;

  // Returns a Quote AND the encoded transaction ready to submit
  planAndQuote(p: SwapPlan): Promise<{
    quote: SwapQuote;
    tx: { to: `0x${string}`; data: `0x${string}`; value?: bigint };
    execMeta?: Record<string, unknown>;
  }>;

  // Handles allowance + optional simulate + execution
  execute(planned: {
    quote: SwapQuote;
    tx: { to: `0x${string}`; data: `0x${string}`; value?: bigint };
    plan: SwapPlan;
    execMeta?: Record<string, unknown>;
  }): Promise<SwapResult>;
}

