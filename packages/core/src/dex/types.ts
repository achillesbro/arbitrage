export type DexFamily =
  | 'univ2'
  | 'univ2_solidly'
  | 'univ3'
  | 'algebra';

export type Address = `0x${string}`;

// -------- ROUTER PROFILE (per DEX, provided as configuration) --------

export type V3RouterVariant =
  | 'router01_flat'        // HyperSwap-like: selector 0x414bf389
  | 'swaprouter_tuple';    // Uniswap official SwapRouter: selector 0x04e45aaf

export type V3QuoterOrder = ('v2' | 'v1')[];

export interface RouterProfile {
  key: string;
  name: string;
  family: DexFamily;
  router: Address;
  factory?: Address;
  weth9?: Address;
  // V3-specific properties:
  quoterV2?: Address;
  quoterV1?: Address;
  v3RouterVariant?: V3RouterVariant;
  v3QuoterOrder?: V3QuoterOrder;
  pathEncoding: 'v2_array' | 'solidly_simple' | 'v3' | 'algebra';
  meta?: Record<string, unknown>;
}

// -------- QUOTE + ENCODE PARAMS --------

export interface QuoteParamsSingle {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  fee?: number;              // For V3 fee-tiered only, provided by classifier later
  tickSpacing?: number;     // For V3 tick-spacing only, provided by classifier later
  stable?: boolean;          // For Solidly only, provided by classifier later
  sqrtPriceLimitX96?: bigint; // Optional for V3/Algebra
  poolAddress?: Address;     // Optional: pool address for Algebra/V4 deployer validation
}

export interface QuoteResult {
  amountOut: bigint;
  aux?: Record<string, unknown>;
}

export interface EncodeParamsSingle extends QuoteParamsSingle {
  recipient: Address;
  deadline: bigint;
  amountOutMinimum: bigint;
}

export interface EncodedSwap {
  to: Address;
  data: `0x${string}`;
  value?: bigint;
}

export interface DexAdapter {
  family: DexFamily;
  supports(params: Partial<QuoteParamsSingle>): boolean;
  quote(p: QuoteParamsSingle): Promise<QuoteResult>;
  encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap>;
}
