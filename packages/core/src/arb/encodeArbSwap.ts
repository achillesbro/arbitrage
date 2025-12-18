/**
 * Swap Calldata Encoders for Arbitrage Contract
 * 
 * These helpers encode swap calldata for different router types.
 * The key difference from regular swaps: recipient is the arb contract, not your wallet.
 */

import { encodeFunctionData, encodeAbiParameters, type Address } from 'viem';
import type { RouterProfile } from '../dex/types.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export interface V3SwapParams {
  tokenIn: Address;
  tokenOut: Address;
  fee: number;                    // 500, 3000, 10000 for V3
  recipient: Address;             // Should be arb contract address
  amountIn: bigint;
  amountOutMinimum: bigint;
  sqrtPriceLimitX96?: bigint;     // 0 for no limit
  deadline?: bigint;              // Defaults to 5 min from now
}

export interface V2SwapParams {
  tokenIn: Address;
  tokenOut: Address;
  recipient: Address;             // Should be arb contract address
  amountIn: bigint;
  amountOutMin: bigint;
  deadline?: bigint;
}

export interface AlgebraSwapParams {
  tokenIn: Address;
  tokenOut: Address;
  deployer: Address;              // Algebra-specific: pool deployer address (usually 0x0)
  recipient: Address;             // Should be arb contract address
  amountIn: bigint;
  amountOutMinimum: bigint;
  sqrtPriceLimitX96?: bigint;
  deadline?: bigint;
}

export interface SolidlySwapParams {
  tokenIn: Address;
  tokenOut: Address;
  stable: boolean;                // true for stable pairs, false for volatile
  recipient: Address;             // Should be arb contract address
  amountIn: bigint;
  amountOutMin: bigint;
  deadline?: bigint;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ABIs (minimal for encoding)
// ═══════════════════════════════════════════════════════════════════════════════

const V3_SWAP_ROUTER_ABI = [
  {
    name: 'exactInputSingle',
    type: 'function',
    stateMutability: 'payable',
    inputs: [{
      name: 'params',
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'recipient', type: 'address' },
        { name: 'deadline', type: 'uint256' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'amountOutMinimum', type: 'uint256' },
        { name: 'sqrtPriceLimitX96', type: 'uint160' },
      ]
    }],
    outputs: [{ type: 'uint256' }]
  }
] as const;

// Router01 style (HyperSwap) - flat parameters
const V3_ROUTER01_ABI = [
  {
    name: 'exactInputSingle',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'recipient', type: 'address' },
      { name: 'deadline', type: 'uint256' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMinimum', type: 'uint256' },
      { name: 'sqrtPriceLimitX96', type: 'uint160' },
    ],
    outputs: [{ type: 'uint256' }]
  }
] as const;

const V2_ROUTER_ABI = [
  {
    name: 'swapExactTokensForTokens',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'path', type: 'address[]' },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }]
  }
] as const;

const ALGEBRA_ROUTER_ABI = [
  {
    name: 'exactInputSingle',
    type: 'function',
    stateMutability: 'payable',
    inputs: [{
      name: 'params',
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'deployer', type: 'address' },    // Required for Algebra!
        { name: 'recipient', type: 'address' },
        { name: 'deadline', type: 'uint256' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'amountOutMinimum', type: 'uint256' },
        { name: 'limitSqrtPrice', type: 'uint160' },
      ]
    }],
    outputs: [{ type: 'uint256' }]
  }
] as const;

const SOLIDLY_ROUTER_ABI = [
  {
    name: 'swapExactTokensForTokensSimple',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'tokenFrom', type: 'address' },
      { name: 'tokenTo', type: 'address' },
      { name: 'stable', type: 'bool' },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [{ name: 'amounts', type: 'uint256[]' }]
  }
] as const;

// ═══════════════════════════════════════════════════════════════════════════════
// HELPER FUNCTIONS
// ═══════════════════════════════════════════════════════════════════════════════

function getDeadline(deadlineSec = 300): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + deadlineSec);
}

// ═══════════════════════════════════════════════════════════════════════════════
// ENCODERS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Encode V3 swap (tuple style - Uniswap SwapRouter, Hybra, Ramses)
 * 
 * Uses the profile's v3RouterVariant to determine the correct encoding:
 * - router01_flat: Uses Router01 encoding (0x414bf389) with flat parameters
 * - swaprouter_tuple: Uses SwapRouter encoding (0x04e45aaf) with tuple parameters
 * 
 * @example
 * const data = encodeV3SwapTuple({
 *   tokenIn: USDC,
 *   tokenOut: WETH,
 *   fee: 3000,
 *   recipient: arbContract,
 *   amountIn: parseUnits("100", 6),
 *   amountOutMinimum: 0n,
 * }, profile);
 */
export function encodeV3SwapTuple(params: V3SwapParams, profile?: RouterProfile): `0x${string}` {
  // Check profile's v3RouterVariant to determine encoding style
  // If profile says router01_flat, use Router01 encoding even though classified as v3_tuple
  if (profile?.v3RouterVariant === 'router01_flat') {
    return encodeV3SwapFlat(params);
  }
  
  // Standard SwapRouter tuple style (0x04e45aaf)
  // Default behavior if no profile provided or v3RouterVariant is swaprouter_tuple
  return encodeFunctionData({
    abi: V3_SWAP_ROUTER_ABI,
    functionName: 'exactInputSingle',
    args: [{
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      fee: params.fee,
      recipient: params.recipient,
      deadline: params.deadline ?? getDeadline(),
      amountIn: params.amountIn,
      amountOutMinimum: params.amountOutMinimum,
      sqrtPriceLimitX96: params.sqrtPriceLimitX96 ?? 0n,
    }]
  });
}

/**
 * Encode V3 swap (flat style - HyperSwap Router01)
 * 
 * Router01 uses flat parameters with selector 0x414bf389
 * We manually set the selector to ensure correctness (viem's encodeFunctionData
 * may generate a different selector if ABI doesn't match exactly)
 * 
 * @example
 * const data = encodeV3SwapFlat({
 *   tokenIn: USDC,
 *   tokenOut: WETH,
 *   fee: 3000,
 *   recipient: arbContract,
 *   amountIn: parseUnits("100", 6),
 *   amountOutMinimum: 0n,
 * });
 */
export function encodeV3SwapFlat(params: V3SwapParams): `0x${string}` {
  // Router01 exactInputSingle selector: 0x414bf389
  // Parameters (flat): tokenIn, tokenOut, fee, recipient, deadline, amountIn, amountOutMinimum, sqrtPriceLimitX96
  const selector = '0x414bf389';
  
  const encodedParams = encodeAbiParameters(
    [
      { type: 'address' },  // tokenIn
      { type: 'address' },  // tokenOut
      { type: 'uint24' },   // fee
      { type: 'address' },  // recipient
      { type: 'uint256' },  // deadline
      { type: 'uint256' },  // amountIn
      { type: 'uint256' },  // amountOutMinimum
      { type: 'uint160' },  // sqrtPriceLimitX96
    ],
    [
      params.tokenIn,
      params.tokenOut,
      params.fee,
      params.recipient,
      params.deadline ?? getDeadline(),
      params.amountIn,
      params.amountOutMinimum,
      params.sqrtPriceLimitX96 ?? 0n,
    ]
  );
  
  return `${selector}${encodedParams.slice(2)}` as `0x${string}`;
}

/**
 * Encode V2 swap (UniswapV2 style)
 * 
 * @example
 * const data = encodeV2Swap({
 *   tokenIn: USDC,
 *   tokenOut: WETH,
 *   recipient: arbContract,
 *   amountIn: parseUnits("100", 6),
 *   amountOutMin: 0n,
 * });
 */
export function encodeV2Swap(params: V2SwapParams): `0x${string}` {
  return encodeFunctionData({
    abi: V2_ROUTER_ABI,
    functionName: 'swapExactTokensForTokens',
    args: [
      params.amountIn,
      params.amountOutMin,
      [params.tokenIn, params.tokenOut],
      params.recipient,
      params.deadline ?? getDeadline(),
    ]
  });
}

/**
 * Encode Algebra swap (Kittenswap style)
 * 
 * @example
 * const data = encodeAlgebraSwap({
 *   tokenIn: USDC,
 *   tokenOut: WETH,
 *   recipient: arbContract,
 *   amountIn: parseUnits("100", 6),
 *   amountOutMinimum: 0n,
 * });
 */
export function encodeAlgebraSwap(params: AlgebraSwapParams): `0x${string}` {
  return encodeFunctionData({
    abi: ALGEBRA_ROUTER_ABI,
    functionName: 'exactInputSingle',
    args: [{
      tokenIn: params.tokenIn,
      tokenOut: params.tokenOut,
      deployer: params.deployer,  // Required for Algebra routers!
      recipient: params.recipient,
      deadline: params.deadline ?? getDeadline(),
      amountIn: params.amountIn,
      amountOutMinimum: params.amountOutMinimum,
      limitSqrtPrice: params.sqrtPriceLimitX96 ?? 0n,
    }]
  });
}

/**
 * Encode Solidly swap (Hybra Solidly style)
 * 
 * @example
 * const data = encodeSolidlySwap({
 *   tokenIn: USDC,
 *   tokenOut: WETH,
 *   stable: false,
 *   recipient: arbContract,
 *   amountIn: parseUnits("100", 6),
 *   amountOutMin: 0n,
 * });
 */
export function encodeSolidlySwap(params: SolidlySwapParams): `0x${string}` {
  return encodeFunctionData({
    abi: SOLIDLY_ROUTER_ABI,
    functionName: 'swapExactTokensForTokensSimple',
    args: [
      params.amountIn,
      params.amountOutMin,
      params.tokenIn,
      params.tokenOut,
      params.stable,
      params.recipient,
      params.deadline ?? getDeadline(),
    ]
  });
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTER TYPE MAPPING
// ═══════════════════════════════════════════════════════════════════════════════

export type RouterType = 'v3_tuple' | 'v3_flat' | 'v2' | 'algebra' | 'solidly';

/**
 * Known router types on HyperEVM
 */
export const ROUTER_TYPES: Record<string, RouterType> = {
  // V3 Tuple style (SwapRouter)
  '0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801': 'v3_tuple',  // Hybra CL V3
  '0xbEc2Bf10B7172C8E5621569bD285E9adB1806426': 'v3_tuple',  // Hybra CL V4
  '0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6': 'v3_tuple',  // UltraSolid V3
  '0x76D91074B46fF76E04FE59a90526a40009943fd2': 'v3_tuple',  // Ramses V3
  '0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B': 'v3_tuple',  // Project X
  
  // V3 Flat style (Router01)
  '0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D': 'v3_flat',   // HyperSwap V3
  
  // V2 style
  '0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A': 'v2',        // HyperSwap V2
  '0xaF9C7c48e8489F640c6694037bA24846a1fEC60e': 'v2',        // UltraSolid V2
  '0xdcC44285fBc236457A5cd91C2f77AD8421B0D8ED': 'v2',        // Ramses V2
  
  // Algebra style
  '0x4e73E421480a7E0C24fB3c11019254edE194f736': 'algebra',   // Kittenswap
  '0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9': 'algebra',   // Nest Exchange
  
  // Solidly style
  '0x0d76Fcf33C6EDeD05696549757d136788C98CC9D': 'solidly',   // Hybra Solidly
};

/**
 * Get the encoder function for a router
 */
export function getRouterType(router: Address): RouterType | undefined {
  return ROUTER_TYPES[router.toLowerCase()] ?? ROUTER_TYPES[router];
}

/**
 * Encode swap based on router type
 * 
 * @example
 * const data = encodeSwapForRouter(
 *   '0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D', // HyperSwap V3
 *   {
 *     tokenIn: USDC,
 *     tokenOut: WETH,
 *     fee: 3000,
 *     recipient: arbContract,
 *     amountIn: parseUnits("100", 6),
 *     amountOutMinimum: 0n,
 *   }
 * );
 */
export function encodeSwapForRouter(
  router: Address,
  params: V3SwapParams | V2SwapParams | AlgebraSwapParams | SolidlySwapParams
): `0x${string}` {
  const routerType = getRouterType(router);
  
  switch (routerType) {
    case 'v3_tuple':
      return encodeV3SwapTuple(params as V3SwapParams);
    case 'v3_flat':
      return encodeV3SwapFlat(params as V3SwapParams);
    case 'v2':
      return encodeV2Swap(params as V2SwapParams);
    case 'algebra':
      return encodeAlgebraSwap(params as AlgebraSwapParams);
    case 'solidly':
      return encodeSolidlySwap(params as SolidlySwapParams);
    default:
      throw new Error(`Unknown router type for ${router}`);
  }
}

