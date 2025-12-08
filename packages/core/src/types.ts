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

