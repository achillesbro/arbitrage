import { parseAbi, type Address, type PublicClient } from "viem";

// Quoter V1 ABI - returns single uint256
export const QUOTER_V1_ABI = parseAbi([
  "function quoteExactInputSingle(address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96) external returns (uint256 amountOut)"
]);

// Quoter V2 ABI - returns tuple with more data
export const QUOTER_V2_ABI = parseAbi([
  "function quoteExactInputSingle((address tokenIn, address tokenOut, uint24 fee, uint256 amountIn, uint160 sqrtPriceLimitX96)) external returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate)"
]);

export interface QuoteParams {
  tokenIn: Address;
  tokenOut: Address;
  fee: number;
  amountIn: bigint;
  sqrtPriceLimitX96?: bigint;
}

export interface QuoteResult {
  amountOut: bigint;
  version: "V1" | "V2";
  sqrtPriceX96After?: bigint;
  initializedTicksCrossed?: number;
  gasEstimate?: bigint;
}

/**
 * Probe to detect which Quoter version is available and functional
 */
export async function probeQuoter(
  pub: PublicClient,
  quoterV2Addr: Address,
  quoterV1Addr: Address,
  testParams: QuoteParams
): Promise<"V1" | "V2" | null> {
  // Try V2 first
  try {
    await pub.readContract({
      address: quoterV2Addr,
      abi: QUOTER_V2_ABI,
      functionName: "quoteExactInputSingle",
      args: [{
        tokenIn: testParams.tokenIn,
        tokenOut: testParams.tokenOut,
        fee: testParams.fee,
        amountIn: testParams.amountIn,
        sqrtPriceLimitX96: testParams.sqrtPriceLimitX96 ?? 0n
      }]
    });
    return "V2";
  } catch {
    // Fallback to V1
    try {
      await pub.readContract({
        address: quoterV1Addr,
        abi: QUOTER_V1_ABI,
        functionName: "quoteExactInputSingle",
        args: [
          testParams.tokenIn,
          testParams.tokenOut,
          testParams.fee,
          testParams.amountIn,
          testParams.sqrtPriceLimitX96 ?? 0n
        ]
      });
      return "V1";
    } catch {
      return null;
    }
  }
}

/**
 * Get quote from the best available quoter (V2 preferred, falls back to V1)
 */
export async function quoteExactInputSingle(
  pub: PublicClient,
  quoterV2Addr: Address,
  quoterV1Addr: Address,
  params: QuoteParams
): Promise<QuoteResult> {
  // Try V2 first
  try {
    const result = await pub.readContract({
      address: quoterV2Addr,
      abi: QUOTER_V2_ABI,
      functionName: "quoteExactInputSingle",
      args: [{
        tokenIn: params.tokenIn,
        tokenOut: params.tokenOut,
        fee: params.fee,
        amountIn: params.amountIn,
        sqrtPriceLimitX96: params.sqrtPriceLimitX96 ?? 0n
      }]
    }) as [bigint, bigint, number, bigint];
    
    return {
      amountOut: result[0],
      version: "V2",
      sqrtPriceX96After: result[1],
      initializedTicksCrossed: result[2],
      gasEstimate: result[3]
    };
  } catch (e) {
    // Fallback to V1
    try {
      const amountOut = await pub.readContract({
        address: quoterV1Addr,
        abi: QUOTER_V1_ABI,
        functionName: "quoteExactInputSingle",
        args: [
          params.tokenIn,
          params.tokenOut,
          params.fee,
          params.amountIn,
          params.sqrtPriceLimitX96 ?? 0n
        ]
      }) as bigint;
      
      return {
        amountOut,
        version: "V1"
      };
    } catch (error) {
      throw new Error(`Both QuoterV1 and QuoterV2 failed. V2 error: ${e instanceof Error ? e.message : String(e)}, V1 error: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Apply slippage tolerance to quote amount
 * @param amountOut - The quoted output amount
 * @param slippageBps - Slippage in basis points (e.g., 50 = 0.5%, 100 = 1%)
 * @returns Minimum output amount after applying slippage
 */
export function applySlippage(amountOut: bigint, slippageBps: number): bigint {
  if (slippageBps < 0 || slippageBps >= 10_000) {
    throw new Error("Slippage must be between 0 and 10000 basis points (0-100%)");
  }
  return (amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
}

