import { encodeAbiParameters, pad, concatHex, type Address } from "viem";
import { type V3SwapParams, type RouterProfile, type BuildResult } from "./types.js";

/**
 * Router01 exactInputSingle:
 * selector 0x414bf389
 * params (flat): (address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)
 * Note: deadline BEFORE amountIn (differs from standard tuple order).
 */
export function encodeExactInputSingleRouter01(
  p: V3SwapParams,
): BuildResult {
  const selector = "0x414bf389";
  const encoded = encodeAbiParameters(
    [
      { type: "address" },
      { type: "address" },
      { type: "uint24" },
      { type: "address" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint256" },
      { type: "uint160" },
    ],
    [
      p.tokenIn,
      p.tokenOut,
      p.fee,
      p.recipient,
      p.deadline,
      p.amountIn,
      p.amountOutMinimum,
      p.sqrtPriceLimitX96
    ]
  );
  return { selector: selector as `0x${string}`, calldata: concatHex([selector as `0x${string}`, encoded]) };
}

/**
 * Router02 exactInputSingle (standard tuple) — we keep for future use.
 * selector 0x04e45aaf
 * tuple: (address tokenIn, address tokenOut, uint24 fee, address recipient, uint256 deadline, uint256 amountIn, uint256 amountOutMinimum, uint160 sqrtPriceLimitX96)
 * Note: Same order as Router01 but wrapped as a tuple for ABI; selector differs.
 */
export function encodeExactInputSingleRouter02(
  p: V3SwapParams,
): BuildResult {
  const selector = "0x04e45aaf";
  const encodedTuple = encodeAbiParameters(
    [
      {
        type: "tuple",
        components: [
          { type: "address", name: "tokenIn" },
          { type: "address", name: "tokenOut" },
          { type: "uint24",  name: "fee" },
          { type: "address", name: "recipient" },
          { type: "uint256", name: "deadline" },
          { type: "uint256", name: "amountIn" },
          { type: "uint256", name: "amountOutMinimum" },
          { type: "uint160", name: "sqrtPriceLimitX96" }
        ]
      }
    ],
    [{
      tokenIn: p.tokenIn,
      tokenOut: p.tokenOut,
      fee: p.fee,
      recipient: p.recipient,
      deadline: p.deadline,
      amountIn: p.amountIn,
      amountOutMinimum: p.amountOutMinimum,
      sqrtPriceLimitX96: p.sqrtPriceLimitX96
    }]
  );
  return { selector: selector as `0x${string}`, calldata: concatHex([selector as `0x${string}`, encodedTuple]) };
}

export function buildSwapCalldataFromProfile(
  profile: RouterProfile,
  params: V3SwapParams
): BuildResult {
  if (profile.routerKind === 'univ3_router01') {
    return encodeExactInputSingleRouter01(params);
  }
  if (profile.routerKind === 'univ3') {
    return encodeExactInputSingleRouter02(params);
  }
  throw new Error(`RouterKind not supported in this minimal scaffold: ${profile.routerKind}`);
}

