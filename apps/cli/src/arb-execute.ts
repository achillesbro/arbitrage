#!/usr/bin/env tsx

/**
 * CLI for executing 2-leg arbitrage through SimpleArbitrage contract
 * 
 * Usage:
 *   npx tsx src/arb-execute.ts \
 *     --pool1=0x... --pool2=0x... \
 *     --tokenIn=0x... --tokenMid=0x... --tokenOut=0x... \
 *     --amountIn=100 --minProfit=0.5
 * 
 * For circular arb (tokenIn == tokenOut):
 *   npx tsx src/arb-execute.ts \
 *     --pool1=0x... --pool2=0x... \
 *     --tokenIn=0x... --tokenMid=0x... \
 *     --amountIn=100 --minProfit=0.5
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { 
  createPublicClient, createWalletClient, http, defineChain, 
  formatUnits, parseUnits, decodeEventLog, type Address 
} from 'viem';

// Timing helper
function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
import { privateKeyToAccount } from 'viem/accounts';
import { 
  classifyPool, 
  getProfileByKey,
  getLockedProfile, 
  setLockedProfile,
  clearProfileLock,
  getPoolFactory,
  getPoolMetadata,
  setPoolMetadata,
  hasPoolMetadata,
  getTokenMetadata,
  setTokenMetadata,
  isContractApprovedForAllRouters,
  cacheContractApproval,
  areRoutersWhitelistedCached,
  cacheRoutersWhitelist,
  ROUTER_PROFILES,
  buildSwapCallFromProfile,
  type BuildSwapCallResult,
  // Keep old encoders for reference (not used in execution path)
  encodeV3SwapTuple,
  encodeV3SwapFlat,
  encodeV2Swap,
  encodeAlgebraSwap,
  encodeSolidlySwap,
  ROUTER_TYPES,
  type RouterType,
} from '@amm-arb-bot/core';
import { DaemonClient } from '@arb/hypercore';

// Configuration
const USE_DAEMON = process.env.USE_DAEMON !== 'false'; // Default to true

// Contract address from environment variable
const ARB_CONTRACT = (process.env.ARB_CONTRACT || '0x5f46e958d073DDC0A426A65F4D8a0ee880E05bc7') as `0x${string}`;

// Contract ABI v2 with allowLoss, deadline
const ARB_ABI = [
  {
    name: 'executeArbitrageWithTransfer',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'inputToken', type: 'address' },
      { name: 'inputAmount', type: 'uint256' },
      { name: 'profitToken', type: 'address' },
      { name: 'minProfit', type: 'uint256' },
      { name: 'allowLoss', type: 'bool' },
      { name: 'deadline', type: 'uint256' },
      { name: 'router1', type: 'address' },
      { name: 'swapData1', type: 'bytes' },
      { name: 'router2', type: 'address' },
      { name: 'swapData2', type: 'bytes' },
    ],
    outputs: [{ name: 'profit', type: 'int256' }],
  },
  {
    name: 'executeArbitrageWithTransferMaxLoss',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'inputToken', type: 'address' },
      { name: 'inputAmount', type: 'uint256' },
      { name: 'profitToken', type: 'address' },
      { name: 'maxLoss', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
      { name: 'router1', type: 'address' },
      { name: 'swapData1', type: 'bytes' },
      { name: 'router2', type: 'address' },
      { name: 'swapData2', type: 'bytes' },
    ],
    outputs: [{ name: 'profit', type: 'int256' }],
  },
  {
    name: 'executeArbitrage',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'profitToken', type: 'address' },
      { name: 'minProfit', type: 'uint256' },
      { name: 'allowLoss', type: 'bool' },
      { name: 'deadline', type: 'uint256' },
      { name: 'router1', type: 'address' },
      { name: 'swapData1', type: 'bytes' },
      { name: 'router2', type: 'address' },
      { name: 'swapData2', type: 'bytes' },
    ],
    outputs: [{ name: 'profit', type: 'int256' }],
  },
  { name: 'getBalance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'isRouterAllowed', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
  { name: 'getRouterAllowance', type: 'function', stateMutability: 'view', inputs: [{ name: 'token', type: 'address' }, { name: 'router', type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'paused', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  // Events
  {
    name: 'ArbitrageExecuted',
    type: 'event',
    inputs: [
      { name: 'executor', type: 'address', indexed: true },
      { name: 'profitToken', type: 'address', indexed: true },
      { name: 'profit', type: 'int256', indexed: false },
      { name: 'gasUsed', type: 'uint256', indexed: false },
    ],
  },
  // Custom errors
  { name: 'UnprofitableTrade', type: 'error', inputs: [{ name: 'balanceBefore', type: 'uint256' }, { name: 'balanceAfter', type: 'uint256' }, { name: 'minProfit', type: 'uint256' }] },
  { name: 'SwapFailed', type: 'error', inputs: [{ name: 'swapIndex', type: 'uint8' }, { name: 'returnData', type: 'bytes' }] },
  { name: 'RouterNotAllowed', type: 'error', inputs: [{ name: 'router', type: 'address' }] },
  { name: 'ExecutorNotAllowed', type: 'error', inputs: [{ name: 'executor', type: 'address' }] },
  { name: 'ContractPaused', type: 'error', inputs: [] },
  { name: 'DeadlineExpired', type: 'error', inputs: [{ name: 'deadline', type: 'uint256' }, { name: 'currentTime', type: 'uint256' }] },
  { name: 'ExcessiveLoss', type: 'error', inputs: [{ name: 'balanceBefore', type: 'uint256' }, { name: 'balanceAfter', type: 'uint256' }, { name: 'maxLoss', type: 'uint256' }] },
  { name: 'ZeroAddress', type: 'error', inputs: [] },
  { name: 'ArrayLengthMismatch', type: 'error', inputs: [] },
] as const;

const ERC20_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'allowance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'approve', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;

const POOL_ABI = [
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'fee', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint24' }] },
  { name: 'stable', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'bool' }] },
  { name: 'tickSpacing', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'int24' }] },
] as const;

function arg(k: string, d?: string): string | undefined {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
}

function getDeadline(sec = 300): bigint {
  return BigInt(Math.floor(Date.now() / 1000) + sec);
}

interface PoolInfo {
  address: Address;
  token0: Address;
  token1: Address;
  fee?: number;
  tickSpacing?: number;
  stable?: boolean;
  profileKey: string;
  router: Address;
  routerType: RouterType;
}

async function getPoolInfo(publicClient: any, pool: Address, rpc: string): Promise<PoolInfo> {
  // Check profile lock and metadata cache first (fast path)
  let profileKey: string | undefined = getLockedProfile(pool);
  const cachedMetadata = getPoolMetadata(pool);
  
  // Validate locked profile
  if (profileKey) {
    try {
      getProfileByKey(profileKey);
    } catch (e) {
      console.log(`⚠️  Cached profile "${profileKey}" invalid, re-classifying...`);
      clearProfileLock(pool);
      profileKey = undefined;
    }
  }
  
  // If both profile and metadata are cached, use fast path
  if (profileKey && cachedMetadata) {
    const profile = getProfileByKey(profileKey);
    const router = profile.router as Address;
    const routerType = ROUTER_TYPES[router.toLowerCase()] || ROUTER_TYPES[router];
    
    if (!routerType) {
      throw new Error(`Unknown router type for ${router} (profile: ${profileKey})`);
    }
    
    console.log(`  [CACHE] Using cached: ${profileKey}`);
    return {
      address: pool,
      token0: cachedMetadata.token0 as Address,
      token1: cachedMetadata.token1 as Address,
      fee: cachedMetadata.fee,
      tickSpacing: cachedMetadata.tickSpacing,
      stable: cachedMetadata.stable,
      profileKey,
      router,
      routerType,
    };
  }
  
  // Slow path: fetch from RPC
  const [token0, token1] = await Promise.all([
    publicClient.readContract({ address: pool, abi: POOL_ABI, functionName: 'token0' }),
    publicClient.readContract({ address: pool, abi: POOL_ABI, functionName: 'token1' }),
  ]);

  let fee: number | undefined;
  let stable: boolean | undefined;
  let tickSpacing: number | undefined;

  try {
    fee = Number(await publicClient.readContract({ address: pool, abi: POOL_ABI, functionName: 'fee' }));
  } catch {}

  try {
    stable = await publicClient.readContract({ address: pool, abi: POOL_ABI, functionName: 'stable' });
  } catch {}

  try {
    tickSpacing = Number(await publicClient.readContract({ address: pool, abi: POOL_ABI, functionName: 'tickSpacing' }));
  } catch {}

  // Classify pool to get profile if not cached
  if (!profileKey) {
    const traits = await classifyPool(pool, { rpc, preferCache: true });
    
    // Match profile by factory address (most accurate)
    const factory = await getPoolFactory(publicClient, pool);
    const factoryMatch = ROUTER_PROFILES.find(p => 
      p.factory && p.factory.toLowerCase() === factory.toLowerCase()
    );
    
    if (factoryMatch) {
      profileKey = factoryMatch.key;
      console.log(`  Matched by factory: ${profileKey}`);
    } else {
      // Fallback: match by family and variant
      const matchingProfiles = ROUTER_PROFILES.filter(p => {
        if (p.family !== traits.family) return false;
        if (traits.family === 'univ3') {
          const variant = traits.variant;
          const profileVariant = p.meta?.variant;
          if (variant === 'feeTiered' && profileVariant === 'feeTiered') return true;
          if (variant === 'tickSpacing' && profileVariant === 'tickSpacing') return true;
          if (!variant && !profileVariant) return true;
        }
        return true;
      });
      
      if (matchingProfiles.length > 0) {
        profileKey = matchingProfiles[0].key;
        console.log(`  Matched by family/variant: ${profileKey}`);
      } else {
        throw new Error(`No matching DEX profile: factory=${factory}, family=${traits.family}`);
      }
    }
    
    setLockedProfile(pool, profileKey);
  }

  // Cache metadata for next time
  setPoolMetadata(pool, {
    token0: token0 as string,
    token1: token1 as string,
    fee,
    tickSpacing,
    stable,
  });

  if (!profileKey) {
    throw new Error(`Could not determine profile for pool ${pool}`);
  }

  const profile = getProfileByKey(profileKey);
  if (!profile) {
    throw new Error(`Unknown profile: ${profileKey} for pool ${pool}`);
  }

  const router = profile.router as Address;
  const routerType = ROUTER_TYPES[router.toLowerCase()] || ROUTER_TYPES[router];
  
  if (!routerType) {
    throw new Error(`Unknown router type for ${router} (profile: ${profileKey})`);
  }

  return {
    address: pool,
    token0: token0 as Address,
    token1: token1 as Address,
    fee,
    tickSpacing,
    stable,
    profileKey,
    router,
    routerType,
  };
}

function encodeSwap(
  poolInfo: PoolInfo,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  recipient: Address,
): `0x${string}` {
  const deadline = getDeadline();

  switch (poolInfo.routerType) {
    case 'v3_tuple':
      return encodeV3SwapTuple({
        tokenIn,
        tokenOut,
        fee: poolInfo.fee || 3000,
        recipient,
        amountIn,
        amountOutMinimum: 0n, // Contract will verify profit
        deadline,
      });

    case 'v3_flat':
      return encodeV3SwapFlat({
        tokenIn,
        tokenOut,
        fee: poolInfo.fee || 3000,
        recipient,
        amountIn,
        amountOutMinimum: 0n,
        deadline,
      });

    case 'v2':
      return encodeV2Swap({
        tokenIn,
        tokenOut,
        recipient,
        amountIn,
        amountOutMin: 0n,
        deadline,
      });

    case 'algebra': {
      // Get algebraDeployer from profile (usually 0x0 for Kittenswap)
      const profile = ROUTER_PROFILES.find(p => p.router.toLowerCase() === poolInfo.router.toLowerCase());
      const algebraDeployer = ((profile as any)?.meta?.algebraDeployer || '0x0000000000000000000000000000000000000000') as Address;
      return encodeAlgebraSwap({
        tokenIn,
        tokenOut,
        deployer: algebraDeployer,  // Required for Algebra!
        recipient,
        amountIn,
        amountOutMinimum: 0n,
        deadline,
      });
    }

    case 'solidly':
      return encodeSolidlySwap({
        tokenIn,
        tokenOut,
        stable: poolInfo.stable ?? false,
        recipient,
        amountIn,
        amountOutMin: 0n,
        deadline,
      });

    default:
      throw new Error(`Unsupported router type: ${poolInfo.routerType}`);
  }
}

// Quoter ABIs - V2 uses struct, V1 uses flat args
const QUOTER_V2_SINGLE_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [{
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'fee', type: 'uint24' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'sqrtPriceLimitX96', type: 'uint160' },
      ]
    }],
    outputs: [
      { type: 'uint256' }, // amountOut
      { type: 'uint160' }, // sqrtPriceX96After
      { type: 'uint32' },  // initializedTicksCrossed
      { type: 'uint256' }, // gasEstimate
    ],
  },
] as const;

// Path-based quoter (the one prjx_v3 uses!)
const QUOTER_V2_PATH_ABI = [
  {
    name: 'quoteExactInput',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'path', type: 'bytes' },
      { name: 'amountIn', type: 'uint256' },
    ],
    outputs: [
      { type: 'uint256' }, // amountOut
      { type: 'uint160[]' }, // sqrtPriceX96AfterList
      { type: 'uint32[]' }, // initializedTicksCrossedList  
      { type: 'uint256' }, // gasEstimate
    ],
  },
] as const;

const QUOTER_V1_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'fee', type: 'uint24' },
      { name: 'amountIn', type: 'uint256' },
      { name: 'sqrtPriceLimitX96', type: 'uint160' },
    ],
    outputs: [{ type: 'uint256' }],
  },
] as const;

// Algebra V1 quoter - flat args with deployer
const ALGEBRA_QUOTER_V1_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'tokenIn', type: 'address' },
      { name: 'tokenOut', type: 'address' },
      { name: 'deployer', type: 'address' },  // Required!
      { name: 'amountIn', type: 'uint256' },
      { name: 'limitSqrtPrice', type: 'uint160' },
    ],
    outputs: [
      { type: 'uint256' }, // amountOut
      { type: 'uint16' },  // fee
    ],
  },
] as const;

// Algebra V2 quoter - struct args with deployer
const ALGEBRA_QUOTER_V2_ABI = [
  {
    name: 'quoteExactInputSingle',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [{
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'deployer', type: 'address' },  // Required!
        { name: 'amountIn', type: 'uint256' },
        { name: 'limitSqrtPrice', type: 'uint160' },
      ],
    }],
    outputs: [
      { type: 'uint256' }, // amountOut
      { type: 'uint256' }, // amountIn
      { type: 'uint160' }, // sqrtPriceX96After
      { type: 'uint32' },  // initializedTicksCrossed
      { type: 'uint256' }, // gasEstimate
      { type: 'uint16' },  // fee
    ],
  },
] as const;

// Algebra path-based quoter
const ALGEBRA_QUOTER_PATH_ABI = [
  {
    name: 'quoteExactInput',
    type: 'function',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'path', type: 'bytes' },
      { name: 'amountIn', type: 'uint256' },
    ],
    outputs: [
      { type: 'uint256' }, // amountOut
      { type: 'uint16[]' }, // fees
    ],
  },
] as const;

// Encode V3 path: tokenIn (20 bytes) || fee (3 bytes) || tokenOut (20 bytes)
function encodeV3Path(tokenIn: Address, fee: number, tokenOut: Address): `0x${string}` {
  // Remove 0x prefix, ensure 20 bytes each
  const tokenInClean = tokenIn.toLowerCase().slice(2).padStart(40, '0');
  const tokenOutClean = tokenOut.toLowerCase().slice(2).padStart(40, '0');
  // Fee is 3 bytes (24 bits)
  const feeHex = fee.toString(16).padStart(6, '0');
  return `0x${tokenInClean}${feeHex}${tokenOutClean}`;
}

// Encode Algebra path: tokenIn (20 bytes) || tokenOut (20 bytes) - no fee in path
function encodeAlgebraPath(tokenIn: Address, tokenOut: Address): `0x${string}` {
  const tokenInClean = tokenIn.toLowerCase().slice(2).padStart(40, '0');
  const tokenOutClean = tokenOut.toLowerCase().slice(2).padStart(40, '0');
  return `0x${tokenInClean}${tokenOutClean}`;
}

async function quoteSwap(
  publicClient: any,
  poolInfo: PoolInfo,
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
): Promise<bigint> {
  // Find quoter from registry
  const profile = ROUTER_PROFILES.find(p => p.router.toLowerCase() === poolInfo.router.toLowerCase());
  if (!profile) {
    throw new Error(`No profile found for router ${poolInfo.router}`);
  }

  const quoterV2 = profile.quoterV2;
  const quoterV1 = (profile as any).quoterV1;
  
  if (!quoterV2 || quoterV2 === '0x0000000000000000000000000000000000000000') {
    throw new Error(`No quoter available for router ${poolInfo.router}`);
  }

  const errors: string[] = [];
  const fee = poolInfo.fee || 3000;

  // Try Algebra quoter first if it's an Algebra pool
  if (poolInfo.routerType === 'algebra') {
    // Get algebraDeployer from profile (usually 0x0 for Kittenswap)
    const algebraDeployer = ((profile as any).meta?.algebraDeployer || '0x0000000000000000000000000000000000000000') as Address;
    
    // Try Algebra V2 quoter (struct args) first
    try {
      console.log(`   Trying Algebra V2 quoter (struct) at ${quoterV2}...`);
      const result = await publicClient.readContract({
        address: quoterV2 as Address,
        abi: ALGEBRA_QUOTER_V2_ABI,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn,
          tokenOut,
          deployer: algebraDeployer,
          amountIn,
          limitSqrtPrice: 0n,
        }],
      });
      // V2 returns: amountOut, amountIn, sqrtPriceX96After, ticksCrossed, gasEstimate, fee
      const amountOut = (result as [bigint, bigint, bigint, number, bigint, number])[0];
      console.log(`   ✅ Algebra V2 quoter (struct) succeeded`);
      return amountOut;
    } catch (e: any) {
      errors.push(`Algebra V2 struct: ${e.message?.slice(0, 60) || e}`);
    }

    // Try Algebra V1 quoter (flat args)
    try {
      console.log(`   Trying Algebra V1 quoter (flat) at ${quoterV2}...`);
      const result = await publicClient.readContract({
        address: quoterV2 as Address,
        abi: ALGEBRA_QUOTER_V1_ABI,
        functionName: 'quoteExactInputSingle',
        args: [tokenIn, tokenOut, algebraDeployer, amountIn, 0n],
      });
      const amountOut = (result as [bigint, number])[0];
      console.log(`   ✅ Algebra V1 quoter (flat) succeeded`);
      return amountOut;
    } catch (e: any) {
      errors.push(`Algebra V1 flat: ${e.message?.slice(0, 60) || e}`);
    }

    // Try Algebra path-based
    try {
      console.log(`   Trying Algebra quoter (path) at ${quoterV2}...`);
      const path = encodeAlgebraPath(tokenIn, tokenOut);
      const result = await publicClient.readContract({
        address: quoterV2 as Address,
        abi: ALGEBRA_QUOTER_PATH_ABI,
        functionName: 'quoteExactInput',
        args: [path, amountIn],
      });
      const amountOut = (result as [bigint, number[]])[0];
      console.log(`   ✅ Algebra quoter (path) succeeded`);
      return amountOut;
    } catch (e: any) {
      errors.push(`Algebra path: ${e.message?.slice(0, 60) || e}`);
    }
  }

  // For V3 pools, try path-based FIRST (since prjx_v3 needs this)
  try {
    console.log(`   Trying V2 quoter (path) at ${quoterV2}...`);
    const path = encodeV3Path(tokenIn, fee, tokenOut);
    const result = await publicClient.readContract({
      address: quoterV2 as Address,
      abi: QUOTER_V2_PATH_ABI,
      functionName: 'quoteExactInput',
      args: [path, amountIn],
    });
    const amountOut = (result as [bigint, bigint[], number[], bigint])[0];
    console.log(`   ✅ V2 quoter (path) succeeded`);
    return amountOut;
  } catch (e: any) {
    errors.push(`V2 path: ${e.message?.slice(0, 60) || e}`);
  }

  // Try V2 quoter (struct args)
  try {
    console.log(`   Trying V2 quoter (struct) at ${quoterV2}...`);
    const result = await publicClient.readContract({
      address: quoterV2 as Address,
      abi: QUOTER_V2_SINGLE_ABI,
      functionName: 'quoteExactInputSingle',
      args: [{
        tokenIn,
        tokenOut,
        fee,
        amountIn,
        sqrtPriceLimitX96: 0n,
      }],
    });
    const amountOut = (result as [bigint, bigint, number, bigint])[0];
    console.log(`   ✅ V2 quoter (struct) succeeded`);
    return amountOut;
  } catch (e: any) {
    errors.push(`V2 struct: ${e.message?.slice(0, 60) || e}`);
  }

  // Try V1 quoter (flat args) - use V2 address if no V1 specified
  const v1Addr = quoterV1 || quoterV2;
  try {
    console.log(`   Trying V1 quoter (flat) at ${v1Addr}...`);
    const result = await publicClient.readContract({
      address: v1Addr as Address,
      abi: QUOTER_V1_ABI,
      functionName: 'quoteExactInputSingle',
      args: [tokenIn, tokenOut, fee, amountIn, 0n],
    });
    const amountOut = result as bigint;
    console.log(`   ✅ V1 quoter (flat) succeeded`);
    return amountOut;
  } catch (e: any) {
    errors.push(`V1 flat: ${e.message?.slice(0, 60) || e}`);
  }

  // All quoter methods failed
  throw new Error(`All quoter methods failed:\n${errors.join('\n')}`);
}

async function main() {
  const totalStart = Date.now();
  const timings: Record<string, number> = {};

  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const pk = process.env.PRIVATE_KEY || process.env.PK;
  if (!pk) throw new Error('PRIVATE_KEY required');

  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });

  const account = privateKeyToAccount(pk as `0x${string}`);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const walletClient = createWalletClient({ account, chain, transport: http(rpc) });

  // Parse args
  const pool1 = arg('pool1') as Address | undefined;
  const pool2 = arg('pool2') as Address | undefined;
  const tokenIn = arg('tokenIn') as Address | undefined;
  const tokenMid = arg('tokenMid') as Address | undefined;
  const tokenOut = arg('tokenOut') as Address | undefined;
  const amountInStr = arg('amountIn');
  const minProfitStr = arg('minProfit', '0');
  const maxLossStr = arg('maxLoss');
  const simulate = arg('simulate', 'false') === 'true';
  const useContractBalance = arg('useContractBalance', 'false') === 'true';
  const allowLoss = arg('allowLoss', 'false') === 'true';

  if (!pool1 || !pool2 || !tokenIn || !tokenMid || !amountInStr) {
    console.log(`
Usage:
  npx tsx src/arb-execute.ts \\
    --pool1=0x... --pool2=0x... \\
    --tokenIn=0x... --tokenMid=0x... [--tokenOut=0x...] \\
    --amountIn=100 [--minProfit=0.5] [--maxLoss=1.0] \\
    [--simulate=true] [--useContractBalance=true] [--allowLoss=true]

For circular arb (A → B → A), omit --tokenOut (defaults to tokenIn)

Options:
  --simulate=true         Dry run without executing
  --useContractBalance=true   Use tokens already in contract (executeArbitrage)
  --allowLoss=true        Allow unprofitable trades (for testing only!)
  --maxLoss=1.0           Max loss allowed (uses executeArbitrageWithTransferMaxLoss)
`);
    process.exit(1);
  }

  const actualTokenOut = tokenOut || tokenIn; // Circular arb by default

  // Validate: maxLoss only works with wallet transfer (not contract balance)
  if (maxLossStr && useContractBalance) {
    throw new Error('--maxLoss cannot be used with --useContractBalance. maxLoss requires executeArbitrageWithTransferMaxLoss which pulls from wallet.');
  }

  // Connect daemon early for later confirmation (non-blocking)
  let daemon: DaemonClient | null = null;
  if (USE_DAEMON) {
    try {
      daemon = new DaemonClient();
      await daemon.connect();
    } catch (e) {
      // Will fall back to HTTP polling
    }
  }

  console.log('═'.repeat(60));
  console.log('2-Leg Arbitrage Execution');
  console.log('═'.repeat(60));

  // Get token info (with caching)
  const tokenInfoStart = Date.now();
  
  // Check cache first
  const cachedIn = getTokenMetadata(tokenIn);
  const cachedMid = getTokenMetadata(tokenMid);
  const cachedOut = actualTokenOut.toLowerCase() === tokenIn.toLowerCase() 
    ? cachedIn 
    : actualTokenOut.toLowerCase() === tokenMid.toLowerCase()
      ? cachedMid
      : getTokenMetadata(actualTokenOut);
  
  // Use object to avoid TypeScript assignment issues
  const tokenData = {
    decimalsIn: cachedIn?.decimals ?? 0,
    symbolIn: cachedIn?.symbol ?? '',
    decimalsMid: cachedMid?.decimals ?? 0,
    symbolMid: cachedMid?.symbol ?? '',
    decimalsOut: cachedOut?.decimals ?? 0,
    symbolOut: cachedOut?.symbol ?? '',
  };
  
  // Fetch only uncached tokens in parallel
  const fetchPromises: Promise<void>[] = [];
  
  if (!cachedIn) {
    fetchPromises.push(
      Promise.all([
        publicClient.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: 'decimals' }),
        publicClient.readContract({ address: tokenIn, abi: ERC20_ABI, functionName: 'symbol' }),
      ]).then(([d, s]) => {
        tokenData.decimalsIn = Number(d);
        tokenData.symbolIn = s as string;
        setTokenMetadata(tokenIn, { decimals: tokenData.decimalsIn, symbol: tokenData.symbolIn });
      })
    );
  }
  
  if (!cachedMid) {
    fetchPromises.push(
      Promise.all([
        publicClient.readContract({ address: tokenMid, abi: ERC20_ABI, functionName: 'decimals' }),
        publicClient.readContract({ address: tokenMid, abi: ERC20_ABI, functionName: 'symbol' }),
      ]).then(([d, s]) => {
        tokenData.decimalsMid = Number(d);
        tokenData.symbolMid = s as string;
        setTokenMetadata(tokenMid, { decimals: tokenData.decimalsMid, symbol: tokenData.symbolMid });
      })
    );
  }
  
  if (!cachedOut && actualTokenOut.toLowerCase() !== tokenIn.toLowerCase() && actualTokenOut.toLowerCase() !== tokenMid.toLowerCase()) {
    fetchPromises.push(
      Promise.all([
        publicClient.readContract({ address: actualTokenOut, abi: ERC20_ABI, functionName: 'decimals' }),
        publicClient.readContract({ address: actualTokenOut, abi: ERC20_ABI, functionName: 'symbol' }),
      ]).then(([d, s]) => {
        tokenData.decimalsOut = Number(d);
        tokenData.symbolOut = s as string;
        setTokenMetadata(actualTokenOut, { decimals: tokenData.decimalsOut, symbol: tokenData.symbolOut });
      })
    );
  }
  
  // Wait for all fetches
  await Promise.all(fetchPromises);
  
  // For circular trades, out = in
  if (actualTokenOut.toLowerCase() === tokenIn.toLowerCase()) {
    tokenData.decimalsOut = tokenData.decimalsIn;
    tokenData.symbolOut = tokenData.symbolIn;
  } else if (actualTokenOut.toLowerCase() === tokenMid.toLowerCase()) {
    tokenData.decimalsOut = tokenData.decimalsMid;
    tokenData.symbolOut = tokenData.symbolMid;
  }
  
  // Extract for easier use
  const { decimalsIn, symbolIn, decimalsMid, symbolMid, decimalsOut, symbolOut } = tokenData;
  
  timings.tokenInfo = Date.now() - tokenInfoStart;
  const cacheStatus = cachedIn && cachedMid && cachedOut ? '[CACHED]' : 
    fetchPromises.length === 0 ? '[CACHED]' : `[${3 - fetchPromises.length}/3 cached]`;
  console.log(`[TIMING] Token info: ${formatDuration(timings.tokenInfo)} ${cacheStatus}`);

  const amountIn = parseUnits(amountInStr, decimalsIn);
  const minProfit = parseUnits(minProfitStr!, decimalsOut);
  const maxLoss = maxLossStr ? parseUnits(maxLossStr, decimalsOut) : undefined;

  const isCircular = tokenIn.toLowerCase() === actualTokenOut.toLowerCase();
  console.log(`\nTrade Path: ${symbolIn} → ${symbolMid} → ${symbolOut}${isCircular ? ' (circular)' : ''}`);
  console.log(`Amount In: ${amountInStr} ${symbolIn}`);
  if (maxLoss !== undefined) {
    console.log(`Max Loss: ${maxLossStr} ${symbolOut} (using executeArbitrageWithTransferMaxLoss)`);
  } else {
    console.log(`Min Profit: ${minProfitStr} ${symbolOut}`);
  }
  if (allowLoss) console.log(`Allow Loss: YES (testing mode)`);
  const functionName = useContractBalance 
    ? 'executeArbitrage' 
    : maxLoss !== undefined 
      ? 'executeArbitrageWithTransferMaxLoss' 
      : 'executeArbitrageWithTransfer';
  console.log(`Source: ${useContractBalance ? 'Contract balance' : 'Your wallet'} (${functionName})`);

  // Get pool info
  const poolClassifyStart = Date.now();
  console.log('\n─ Pool 1 ─');
  const poolInfo1 = await getPoolInfo(publicClient, pool1, rpc);
  console.log(`  Address: ${pool1}`);
  console.log(`  Profile: ${poolInfo1.profileKey}`);
  console.log(`  Router: ${poolInfo1.router}`);
  console.log(`  Type: ${poolInfo1.routerType}`);
  console.log(`  Fee: ${poolInfo1.fee ?? 'N/A'}`);

  console.log('\n─ Pool 2 ─');
  const poolInfo2 = await getPoolInfo(publicClient, pool2, rpc);
  console.log(`  Address: ${pool2}`);
  console.log(`  Profile: ${poolInfo2.profileKey}`);
  console.log(`  Router: ${poolInfo2.router}`);
  console.log(`  Type: ${poolInfo2.routerType}`);
  console.log(`  Fee: ${poolInfo2.fee ?? 'N/A'}`);
  timings.poolClassification = Date.now() - poolClassifyStart;
  console.log(`[TIMING] Pool classification: ${formatDuration(timings.poolClassification)}`);

  // Verify routers are whitelisted (with caching)
  const routerCheckStart = Date.now();
  const routersToCheck = [poolInfo1.router, poolInfo2.router];
  
  if (areRoutersWhitelistedCached(routersToCheck, ARB_CONTRACT)) {
    console.log('\n✅ Both routers are whitelisted [CACHED]');
    timings.routerCheck = Date.now() - routerCheckStart;
    console.log(`[TIMING] Router check: ${formatDuration(timings.routerCheck)} (cache hit)`);
  } else {
    const [router1Allowed, router2Allowed] = await Promise.all([
      publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'isRouterAllowed', args: [poolInfo1.router] }),
      publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'isRouterAllowed', args: [poolInfo2.router] }),
    ]);

    if (!router1Allowed) throw new Error(`Router 1 not whitelisted: ${poolInfo1.router}`);
    if (!router2Allowed) throw new Error(`Router 2 not whitelisted: ${poolInfo2.router}`);
    
    // Cache the results
    cacheRoutersWhitelist([
      { router: poolInfo1.router, allowed: true },
      { router: poolInfo2.router, allowed: true },
    ], ARB_CONTRACT);
    
    console.log('\n✅ Both routers are whitelisted');
    timings.routerCheck = Date.now() - routerCheckStart;
    console.log(`[TIMING] Router check: ${formatDuration(timings.routerCheck)}`);
  }

  // Build swap calls using adapter layer (handles all router variants including tickSpacing)
  const quoteStart = Date.now();
  console.log('\n📊 Building swap 1 (using adapter layer)...');
  
  let swapCall1: BuildSwapCallResult;
  try {
    const swap1Params = {
      publicClient,
      profileKey: poolInfo1.profileKey,
      pool: poolInfo1.address,
      tokenIn,
      tokenOut: tokenMid,
      amountIn,
      recipient: ARB_CONTRACT,
      rpc,
      deadlineSec: 300,
      slippageBps: 100,
      fee: poolInfo1.fee,
      tickSpacing: poolInfo1.tickSpacing,
      stable: poolInfo1.stable,
    };
    swapCall1 = await buildSwapCallFromProfile(swap1Params);
    console.log(`   Router: ${swapCall1.to}`);
    console.log(`   Quoted output: ${formatUnits(swapCall1.amountOut, decimalsMid)} ${symbolMid}`);
    console.log(`   Min output: ${formatUnits(swapCall1.minOut, decimalsMid)} ${symbolMid}`);
  } catch (e: any) {
    console.log(`\n❌ BUILD FAILED for swap 1 - Cannot proceed!`);
    console.log(`   Error: ${e.message || e}`);
    console.log(`\n   This indicates swap 1 cannot be quoted/encoded.`);
    console.log(`   Please verify:`);
    console.log(`   1. Pool has sufficient liquidity`);
    console.log(`   2. Pool metadata is correct (fee/tickSpacing/stable)`);
    console.log(`   3. Token pair exists in this pool`);
    throw new Error(`Build failed for swap 1: ${e.message || e}`);
  }
  
  // Use exact quoted amountOut from swap 1 for swap 2 (no buffer)
  // Note: Swap 1 will revert if actual output < minOut, so we can safely use the quoted amountOut
  const swap2Amount = swapCall1.amountOut;
  console.log(`   Swap 2 input (exact quoted amount): ${formatUnits(swap2Amount, decimalsMid)} ${symbolMid}`);
  
  // Build swap 2 to validate the path and expected output
  console.log('\n📊 Building swap 2 (using adapter layer)...');
  let swapCall2: BuildSwapCallResult;
  try {
    const swap2Params = {
      publicClient,
      profileKey: poolInfo2.profileKey,
      pool: poolInfo2.address,
      tokenIn: tokenMid,
      tokenOut: actualTokenOut,
      amountIn: swap2Amount,
      recipient: ARB_CONTRACT,
      rpc,
      deadlineSec: 300,
      slippageBps: 100,
      fee: poolInfo2.fee,
      tickSpacing: poolInfo2.tickSpacing,
      stable: poolInfo2.stable,
    };
    swapCall2 = await buildSwapCallFromProfile(swap2Params);
    console.log(`   Router: ${swapCall2.to}`);
    console.log(`   Expected output: ${formatUnits(swapCall2.amountOut, decimalsOut)} ${symbolOut}`);
    console.log(`   Min output: ${formatUnits(swapCall2.minOut, decimalsOut)} ${symbolOut}`);
    
    // Calculate expected profit/loss
    const expectedProfit = swapCall2.amountOut - amountIn;
    const expectedProfitFormatted = formatUnits(expectedProfit > 0n ? expectedProfit : -expectedProfit, decimalsOut);
    if (expectedProfit > 0n) {
      console.log(`   Expected profit: +${expectedProfitFormatted} ${symbolOut}`);
    } else {
      console.log(`   Expected loss: -${expectedProfitFormatted} ${symbolOut}`);
      if (maxLoss !== undefined) {
        const lossExceedsMax = -expectedProfit > maxLoss;
        if (lossExceedsMax) {
          console.log(`   ⚠️  WARNING: Expected loss (${expectedProfitFormatted}) exceeds maxLoss (${formatUnits(maxLoss, decimalsOut)})`);
        } else {
          console.log(`   ✅ Expected loss within maxLoss limit`);
        }
      }
    }
  } catch (e: any) {
    console.log(`\n❌ BUILD FAILED for swap 2 - Cannot proceed!`);
    console.log(`   Error: ${e.message || e}`);
    console.log(`\n   This indicates swap 2 will likely fail.`);
    console.log(`   Possible causes:`);
    console.log(`   1. Insufficient liquidity in pool 2`);
    console.log(`   2. Price moved significantly since swap 1 quote`);
    console.log(`   3. Pool 2 doesn't support this token pair`);
    console.log(`   4. Pool metadata incorrect (fee/tickSpacing/stable)`);
    throw new Error(`Build failed for swap 2: ${e.message || e}`);
  }
  
  timings.quote = Date.now() - quoteStart;
  console.log(`[TIMING] Quote + Encode: ${formatDuration(timings.quote)}`);

  // Extract swap data from adapter results
  const swapData1 = swapCall1.data;
  const swapData2 = swapCall2.data;
  const router1 = swapCall1.to;
  const router2 = swapCall2.to;
  // Use exact quoted amounts (swap 1 will revert if actual output < minOut, so quoted amountOut is safe to use)
  const swap1QuotedOutput = swapCall1.amountOut;  // Exact quoted output from swap 1
  const swap2QuotedOutput = swapCall2.amountOut;   // Quoted output from swap 2
  
  // Verify routers match profile (should always match, but check for safety)
  if (router1.toLowerCase() !== poolInfo1.router.toLowerCase()) {
    console.log(`⚠️  Warning: Swap 1 router mismatch: adapter=${router1}, profile=${poolInfo1.router}`);
  }
  if (router2.toLowerCase() !== poolInfo2.router.toLowerCase()) {
    console.log(`⚠️  Warning: Swap 2 router mismatch: adapter=${router2}, profile=${poolInfo2.router}`);
  }
  
  console.log(`\nSwap 1 calldata: ${swapData1.slice(0, 66)}...`);
  console.log(`Swap 2 calldata: ${swapData2.slice(0, 66)}...`);

  if (simulate) {
    // Print timing summary even in simulation mode
    const prepTime = Date.now() - totalStart;
    console.log('\n[TIMING SUMMARY - Preparation Only]');
    console.log('─'.repeat(50));
    for (const [step, ms] of Object.entries(timings)) {
      const pct = ((ms / prepTime) * 100).toFixed(1);
      console.log(`  ${step.padEnd(20)} ${formatDuration(ms).padStart(8)} (${pct}%)`);
    }
    console.log('─'.repeat(50));
    console.log(`  ${'TOTAL PREP'.padEnd(20)} ${formatDuration(prepTime).padStart(8)}`);

    console.log('\n═'.repeat(60));
    console.log('SIMULATION MODE - Not executing');
    console.log('═'.repeat(60));
    return;
  }

  // Check allowance from user to contract (for executeArbitrageWithTransfer)
  const approvalStart = Date.now();
  if (!useContractBalance) {
    const allowance = await publicClient.readContract({
      address: tokenIn, abi: ERC20_ABI, functionName: 'allowance', args: [account.address, ARB_CONTRACT]
    });

    if (allowance < amountIn) {
      console.log(`\nApproving ${symbolIn} for contract...`);
      const approveTx = await walletClient.writeContract({
        address: tokenIn,
        abi: ERC20_ABI,
        functionName: 'approve',
        args: [ARB_CONTRACT, amountIn * 10n], // Approve 10x for future use
        account,
        chain,
      });
      await publicClient.waitForTransactionReceipt({ hash: approveTx });
      console.log('✅ Approved');
    }
  }

  // CRITICAL: Check if contract has approved tokens for routers
  // Use cache to skip RPC calls when possible
  const routers = [poolInfo1.router, poolInfo2.router];
  const tokenInCached = isContractApprovedForAllRouters(tokenIn, ARB_CONTRACT, routers);
  const tokenMidCached = tokenMid === tokenIn || isContractApprovedForAllRouters(tokenMid, ARB_CONTRACT, routers);
  
  if (tokenInCached && tokenMidCached) {
    console.log('\n✅ Contract approvals OK [CACHED]');
    timings.approvalCheck = Date.now() - approvalStart;
    console.log(`[TIMING] Approval check: ${formatDuration(timings.approvalCheck)} (cache hit)`);
  } else {
    console.log('\nChecking contract approvals for routers...');
    const [contractApproval1, contractApproval2] = await Promise.all([
      publicClient.readContract({
        address: tokenIn, abi: ERC20_ABI, functionName: 'allowance', args: [ARB_CONTRACT, poolInfo1.router]
      }),
      publicClient.readContract({
        address: tokenMid, abi: ERC20_ABI, functionName: 'allowance', args: [ARB_CONTRACT, poolInfo2.router]
      }),
    ]);

    if (contractApproval1 < amountIn) {
      throw new Error(`Contract has not approved ${symbolIn} for router1 (${poolInfo1.router}). Run: npx tsx src/arb-contract.ts --action=approve --token=${tokenIn}`);
    }
    if (contractApproval2 === 0n) {
      console.log(`⚠️  Warning: Contract has not approved ${symbolMid} for router2. This might cause swap2 to fail.`);
      console.log(`   Run: npx tsx src/arb-contract.ts --action=approve --token=${tokenMid}`);
    }

    // Cache if approval is infinite (max uint256)
    const MAX_UINT = 2n ** 256n - 1n;
    if (contractApproval1 >= MAX_UINT / 2n) {
      cacheContractApproval(tokenIn, ARB_CONTRACT, routers);
    }
    if (contractApproval2 >= MAX_UINT / 2n) {
      cacheContractApproval(tokenMid, ARB_CONTRACT, routers);
    }

    console.log(`✅ Contract approvals OK (router1: ${formatUnits(contractApproval1, decimalsIn)} ${symbolIn}, router2: ${formatUnits(contractApproval2, decimalsMid)} ${symbolMid})`);

    timings.approvalCheck = Date.now() - approvalStart;
    console.log(`[TIMING] Approval check: ${formatDuration(timings.approvalCheck)}`);
  }

  // Capture pre-trade balances for accurate reporting
  const [contractBalanceBefore, eoaBalanceBefore] = await Promise.all([
    publicClient.readContract({
      address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'getBalance', args: [actualTokenOut]
    }) as Promise<bigint>,
    publicClient.readContract({
      address: actualTokenOut, abi: ERC20_ABI, functionName: 'balanceOf', args: [account.address]
    }) as Promise<bigint>,
  ]);

  // Execute arbitrage
  console.log('\n─'.repeat(60));
  console.log('Executing arbitrage...');
  console.log(`Mode: ${useContractBalance ? 'executeArbitrage (use contract balance)' : 'executeArbitrageWithTransfer (transfer from wallet)'}`);
  if (allowLoss) {
    console.log('⚠️  allowLoss=true - unprofitable trades allowed');
  }
  console.log(`Contract ${symbolOut} balance (before): ${formatUnits(contractBalanceBefore, decimalsOut)}`);

  const executionStart = Date.now();
  
  // Deadline: 5 minutes from now (0 = no deadline)
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);

  let txHash: `0x${string}`;

  try {
    if (useContractBalance) {
      // Use executeArbitrage (contract already has tokens)
      console.log('\n📋 Calling executeArbitrage with:');
      console.log(`  profitToken: ${actualTokenOut}`);
      console.log(`  minProfit: ${minProfit}`);
      console.log(`  allowLoss: ${allowLoss}`);
      console.log(`  deadline: ${deadline}`);
      console.log(`  router1: ${router1}`);
      console.log(`  router2: ${router2}`);
      
      txHash = await walletClient.writeContract({
        address: ARB_CONTRACT,
        abi: ARB_ABI,
        functionName: 'executeArbitrage',
        args: [
          actualTokenOut,  // profitToken
          minProfit,       // minProfit
          allowLoss,       // allowLoss (NEW)
          deadline,        // deadline (NEW)
          router1,         // router1 (from adapter)
          swapData1,       // swapData1
          router2,         // router2 (from adapter)
          swapData2,       // swapData2
        ],
        account,
        chain,
      });
    } else {
      // Use executeArbitrageWithTransfer or executeArbitrageWithTransferMaxLoss
      if (maxLoss !== undefined) {
        // Use executeArbitrageWithTransferMaxLoss (pull tokens from user with maxLoss cap)
        console.log('\n📋 Calling executeArbitrageWithTransferMaxLoss with:');
        console.log(`  inputToken: ${tokenIn}`);
        console.log(`  inputAmount: ${amountIn}`);
        console.log(`  profitToken: ${actualTokenOut}`);
        console.log(`  maxLoss: ${maxLoss}`);
        console.log(`  deadline: ${deadline}`);
        console.log(`  router1: ${router1}`);
        console.log(`  router2: ${router2}`);
        
        txHash = await walletClient.writeContract({
          address: ARB_CONTRACT,
          abi: ARB_ABI,
          functionName: 'executeArbitrageWithTransferMaxLoss',
          args: [
            tokenIn,         // inputToken
            amountIn,        // inputAmount
            actualTokenOut,  // profitToken
            maxLoss,         // maxLoss
            deadline,        // deadline
            router1,         // router1 (from adapter)
            swapData1,       // swapData1
            router2,         // router2 (from adapter)
            swapData2,       // swapData2
          ],
          account,
          chain,
        });
      } else {
        // Use executeArbitrageWithTransfer (pull tokens from user)
        console.log('\n📋 Calling executeArbitrageWithTransfer with:');
        console.log(`  inputToken: ${tokenIn}`);
        console.log(`  inputAmount: ${amountIn}`);
        console.log(`  profitToken: ${actualTokenOut}`);
        console.log(`  minProfit: ${minProfit}`);
        console.log(`  allowLoss: ${allowLoss}`);
        console.log(`  deadline: ${deadline}`);
        console.log(`  router1: ${router1}`);
        console.log(`  router2: ${router2}`);
        
        txHash = await walletClient.writeContract({
          address: ARB_CONTRACT,
          abi: ARB_ABI,
          functionName: 'executeArbitrageWithTransfer',
          args: [
            tokenIn,         // inputToken
            amountIn,        // inputAmount
            actualTokenOut,  // profitToken
            minProfit,       // minProfit
            allowLoss,       // allowLoss (NEW)
            deadline,        // deadline (NEW)
            router1,         // router1 (from adapter)
            swapData1,       // swapData1
            router2,         // router2 (from adapter)
            swapData2,       // swapData2
          ],
          account,
          chain,
        });
      }
    }
  } catch (e: any) {
    // Decode error if possible
    const errorData = e?.data || e?.raw || e?.cause?.raw;
    if (errorData && typeof errorData === 'string' && errorData.startsWith('0x')) {
      console.log(`\n❌ Transaction reverted`);
      console.log(`   Error data: ${errorData.slice(0, 66)}...`);
      console.log(`\n   Common causes:`);
      console.log(`   1. Contract hasn't approved tokens for routers`);
      console.log(`      → Run: npx tsx src/arb-contract.ts --action=approve --token=${tokenIn}`);
      if (tokenMid !== tokenIn) {
        console.log(`      → Run: npx tsx src/arb-contract.ts --action=approve --token=${tokenMid}`);
      }
      console.log(`   2. Swap failed (insufficient liquidity, slippage, invalid params)`);
      console.log(`   3. Router call reverted (check swap calldata)`);
    }
    throw e;
  }

  timings.txSend = Date.now() - executionStart;
  console.log(`Tx sent: ${txHash}`);
  console.log(`[TIMING] Tx send: ${formatDuration(timings.txSend)}`);

  const confirmStart = Date.now();
  let receipt: any;
  let confirmMethod = 'http';

  // Try daemon's hot WS first (fastest) - reuse pre-connected daemon
  if (daemon) {
    try {
      console.log('Waiting for confirmation (daemon WS)...');
      const daemonResult = await daemon.evmWaitForTx(txHash, 30_000);
      // Daemon returns status as "success"/"reverted" or "0x1"/"0x0"
      const rawStatus = daemonResult.receipt.status;
      const isSuccess = rawStatus === 'success' || rawStatus === '0x1';
      receipt = {
        blockNumber: BigInt(daemonResult.receipt.blockNumber),
        transactionHash: daemonResult.receipt.transactionHash,
        status: isSuccess ? 'success' : 'reverted',
        gasUsed: BigInt(daemonResult.receipt.gasUsed),
        logs: [], // Fetch only on success for event decoding
      };
      confirmMethod = 'daemon_ws';
      
      // Only fetch full receipt if successful (need logs for event decoding)
      if (isSuccess) {
        const fullReceipt = await publicClient.getTransactionReceipt({ hash: txHash });
        receipt.logs = fullReceipt.logs;
      }
    } catch (e: any) {
      console.log(`[DAEMON] Error: ${e.message?.slice(0, 50)}, falling back to HTTP...`);
    }
  }

  // Fallback to HTTP polling
  if (!receipt) {
    console.log('Waiting for confirmation (HTTP polling)...');
    receipt = await publicClient.waitForTransactionReceipt({ hash: txHash });
    confirmMethod = 'http';
  }
  
  // Cleanup daemon
  if (daemon) {
    daemon.disconnect();
  }
  
  timings.confirmation = Date.now() - confirmStart;
  console.log(`[TIMING] Confirmation (${confirmMethod}): ${formatDuration(timings.confirmation)}`);

  console.log('\n' + '═'.repeat(60));
  console.log('EXECUTION RESULT');
  console.log('═'.repeat(60));
  console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);
  console.log(`Tx Hash: ${txHash}`);
  console.log(`Gas Used: ${receipt.gasUsed}`);

  if (receipt.status === 'success') {
    // Get balances after execution
    const [contractBalanceAfter, eoaBalanceAfter] = await Promise.all([
      publicClient.readContract({
        address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'getBalance', args: [actualTokenOut]
      }) as Promise<bigint>,
      publicClient.readContract({
        address: actualTokenOut, abi: ERC20_ABI, functionName: 'balanceOf', args: [account.address]
      }) as Promise<bigint>,
    ]);

    // Calculate what happened
    // For executeArbitrage (useContractBalance=true):
    //   - Contract had tokens, executed swap, sent ALL back to caller
    //   - PnL = received - input
    // For executeArbitrageWithTransfer:
    //   - Caller sent tokens to contract, contract executed swap, sent ALL back
    //   - PnL = received - sent

    console.log('\n─ Trade Executed ─');
    console.log(`Path: ${symbolIn} → ${symbolMid} → ${symbolOut}`);
    console.log(`Swap 1 input: ${formatUnits(amountIn, decimalsIn)} ${symbolIn}`);
    console.log(`Swap 1 quote: ~${formatUnits(swap1QuotedOutput, decimalsMid)} ${symbolMid}`);
    
    // Decode ArbitrageExecuted event to get exact profit
    console.log('\n─ PnL Summary ─');
    let profitFromEvent: bigint | null = null;
    
    for (const log of receipt.logs) {
      if (log.address.toLowerCase() === ARB_CONTRACT.toLowerCase()) {
        try {
          const decoded = decodeEventLog({
            abi: ARB_ABI,
            data: log.data,
            topics: log.topics,
          });
          if (decoded.eventName === 'ArbitrageExecuted') {
            profitFromEvent = (decoded.args as any).profit;
            break;
          }
        } catch {
          // Not our event, continue
        }
      }
    }
    
    if (profitFromEvent !== null) {
      const isProfit = profitFromEvent >= 0n;
      const absProfit = isProfit ? profitFromEvent : -profitFromEvent;
      const profitFormatted = formatUnits(absProfit, decimalsOut);
      
      if (isProfit) {
        console.log(`✅ Profit: +${profitFormatted} ${symbolOut}`);
      } else {
        console.log(`❌ Loss: -${profitFormatted} ${symbolOut}`);
      }
      
      // Calculate percentage return
      if (amountIn > 0n) {
        const pctChange = (Number(profitFromEvent) / Number(amountIn)) * 100;
        console.log(`   Return: ${pctChange >= 0 ? '+' : ''}${pctChange.toFixed(4)}%`);
      }
      
      // Show actual amounts
      const amountReceived = amountIn + profitFromEvent;
      console.log(`\n   Input:  ${formatUnits(amountIn, decimalsIn)} ${symbolIn}`);
      console.log(`   Output: ${formatUnits(amountReceived, decimalsOut)} ${symbolOut}`);
    } else {
      console.log(`   (Could not decode profit from event)`);
      console.log(`   Trade executed with ${formatUnits(amountIn, decimalsIn)} ${symbolIn} input`);
    }
    
    // For non-circular arb, show different info
    if (tokenIn.toLowerCase() !== actualTokenOut.toLowerCase()) {
      console.log('\n   Note: Non-circular arb - output token differs from input');
    }
  }

  // Print timing summary
  const totalTime = Date.now() - totalStart;
  console.log('\n[TIMING SUMMARY]');
  console.log('─'.repeat(50));
  for (const [step, ms] of Object.entries(timings)) {
    const pct = ((ms / totalTime) * 100).toFixed(1);
    console.log(`  ${step.padEnd(20)} ${formatDuration(ms).padStart(8)} (${pct}%)`);
  }
  console.log('─'.repeat(50));
  console.log(`  ${'TOTAL'.padEnd(20)} ${formatDuration(totalTime).padStart(8)}`);

  console.log('═'.repeat(60));
}

main().catch(e => { console.error(e); process.exit(1); });

