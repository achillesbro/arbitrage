#!/usr/bin/env tsx

/**
 * CLI for executing 2-leg arbitrage through SimpleArbitrage contract
 * 
 * Manual mode:
 *   npx tsx src/arb-execute.ts \
 *     --pool1=0x... --pool2=0x... \
 *     --tokenIn=0x... --tokenMid=0x... --tokenOut=0x... \
 *     --amountIn=100 --minProfit=0.5
 * 
 * Scanner mode (reads from candidates.json):
 *   npx tsx src/arb-execute.ts --from-scanner           # Execute best opportunity
 *   npx tsx src/arb-execute.ts --from-scanner --index=2 # Execute specific one
 *   npx tsx src/arb-execute.ts --from-scanner --dry-run # Show command without executing
 * 
 * For circular arb (tokenIn == tokenOut), omit --tokenOut
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

// ═══════════════════════════════════════════════════════════════════════════════
// SCANNER INTEGRATION
// ═══════════════════════════════════════════════════════════════════════════════

const CANDIDATES_FILE = resolve(__dirname, '../../../.cache/candidates.json');
const META_CACHE = resolve(__dirname, '../../../.cache/pool-metadata.json');

function loadCandidates(): import('@amm-arb-bot/core').ArbCandidate[] {
  if (!existsSync(CANDIDATES_FILE)) {
    console.error('❌ No candidates file found at:', CANDIDATES_FILE);
    console.log('\nRun scanner first:');
    console.log('  npx tsx src/scan-arb-v2.ts --scan --json');
    process.exit(1);
  }
  
  const data = readFileSync(CANDIDATES_FILE, 'utf8');
  return JSON.parse(data);
}

function loadPoolMetadata(): Map<string, PoolMeta> {
  if (!existsSync(META_CACHE)) {
    return new Map();
  }
  const data = readFileSync(META_CACHE, 'utf8');
  const metaList: PoolMeta[] = JSON.parse(data);
  const map = new Map<string, PoolMeta>();
  for (const meta of metaList) {
    map.set(meta.address.toLowerCase(), meta);
  }
  return map;
}

function hasFlag(k: string): boolean {
  return process.argv.includes(`--${k}`);
}

import { 
  createPublicClient, createWalletClient, http, defineChain, 
  formatUnits, parseUnits, decodeEventLog, encodeFunctionData, decodeFunctionData, decodeErrorResult, type Address, type PublicClient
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
  encodeV3SwapTuple,
  encodeV3SwapFlat,
  encodeV2Swap,
  encodeAlgebraSwap,
  encodeSolidlySwap,
  ROUTER_TYPES,
  type RouterType,
  getArbContractAddress,
  fetchPairsByToken,
  getPairPriceUsd,
  quoteExactIn,
  readPoolStatesBatch,
  type PoolMeta,
  type PoolState,
  type V2PoolState,
  type V3PoolState,
  executeCandidateFromHype,
  type ArbCandidate as ExecCandidate,
  rebuildCandidateAtHypeSize,
  type RebuildOptions,
} from '@amm-arb-bot/core';
import { DaemonClient, MarketData, CoreHttp, endpoints, TokenRegistry } from '@arb/hypercore';

const ARB_SIM_ABI = [
  {
    name: 'executeStepsFromHype',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'steps',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'data', type: 'bytes' },
        ],
      },
      { name: 'minHypeProfit', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    name: 'isRouterAllowed',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'router', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
  {
    name: 'getRouterAllowance',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'token', type: 'address' }, { name: 'router', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
  // Custom errors & common revert reasons
  { name: 'RouterNotAllowed', type: 'error', inputs: [{ name: 'router', type: 'address' }] },
  { name: 'ExecutorNotAllowed', type: 'error', inputs: [{ name: 'executor', type: 'address' }] },
  { name: 'ContractPaused', type: 'error', inputs: [] },
  { name: 'DeadlineExpired', type: 'error', inputs: [{ name: 'deadline', type: 'uint256' }, { name: 'currentTime', type: 'uint256' }] },
  { name: 'SwapFailed', type: 'error', inputs: [{ name: 'swapIndex', type: 'uint8' }, { name: 'returnData', type: 'bytes' }] },
] as const;

const V3_POOL_MIN_ABI = [
  { name: 'token0', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'token1', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
] as const;

// Known stablecoin addresses for price derivation
const STABLECOINS: Record<string, number> = {
  '0xb88339cb7199b77e23db6e890353e22632ba630f': 1.0, // USDC
  '0x111111a1a0667d36bd57c0a9f569b98057111111': 1.0, // USDH
  '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb': 1.0, // USDT0
  '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34': 1.0, // USDe
};

/** WHYPE address */
const WHYPE = '0x5555555555555555555555555555555555555555'.toLowerCase();

// ────────────────────────────────────────────────────────────────────────────────
// Scanner-mode size override helpers (currently limited to V3 exactInputSingle "flat")
// ────────────────────────────────────────────────────────────────────────────────

const V3_EXACT_INPUT_SINGLE_FLAT_ABI = [
  {
    type: 'function',
    name: 'exactInputSingle',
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
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
  {
    name: 'getRouterAllowance',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'token', type: 'address' }, { name: 'router', type: 'address' }],
    outputs: [{ type: 'uint256' }],
  },
] as const;

const V3_EXACT_INPUT_SINGLE_TUPLE_ABI = [
  {
    type: 'function',
    name: 'exactInputSingle',
    stateMutability: 'payable',
    inputs: [
      {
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
        ],
      },
    ],
    outputs: [{ name: 'amountOut', type: 'uint256' }],
  },
] as const;

function mulDivFloor(x: bigint, num: bigint, den: bigint): bigint {
  if (den === 0n) throw new Error('mulDivFloor: division by zero');
  if (x === 0n || num === 0n) return 0n;
  return (x * num) / den;
}

type DecodedV3ExactInputSingle =
  | {
      style: 'tuple';
      tokenIn: Address;
      tokenOut: Address;
      fee: bigint;
      recipient: Address;
      deadline: bigint;
      amountIn: bigint;
      amountOutMinimum: bigint;
      sqrtPriceLimitX96: bigint;
    }
  | {
      style: 'flat';
      tokenIn: Address;
      tokenOut: Address;
      fee: bigint;
      recipient: Address;
      deadline: bigint;
      amountIn: bigint;
      amountOutMinimum: bigint;
      sqrtPriceLimitX96: bigint;
    };

function decodeV3ExactInputSingle(data: `0x${string}`): DecodedV3ExactInputSingle | null {
  // tuple-style
  try {
    const decoded = decodeFunctionData({ abi: V3_EXACT_INPUT_SINGLE_TUPLE_ABI as any, data });
    if (decoded.functionName === 'exactInputSingle') {
      const [params] = decoded.args as unknown as [{
        tokenIn: Address;
        tokenOut: Address;
        fee: bigint;
        recipient: Address;
        deadline: bigint;
        amountIn: bigint;
        amountOutMinimum: bigint;
        sqrtPriceLimitX96: bigint;
      }];
      return { style: 'tuple', ...params };
    }
  } catch {
    // ignore
  }
  // flat-style
  try {
    const decoded = decodeFunctionData({ abi: V3_EXACT_INPUT_SINGLE_FLAT_ABI as any, data });
    if (decoded.functionName === 'exactInputSingle') {
      const [
        tokenIn,
        tokenOut,
        fee,
        recipient,
        deadline,
        amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96,
      ] = decoded.args as unknown as [
        Address,
        Address,
        bigint,
        Address,
        bigint,
        bigint,
        bigint,
        bigint,
      ];
      return {
        style: 'flat',
        tokenIn,
        tokenOut,
        fee,
        recipient,
        deadline,
        amountIn,
        amountOutMinimum,
        sqrtPriceLimitX96,
      };
    }
  } catch {
    // ignore
  }
  return null;
}

function encodeV3ExactInputSingle(p: Omit<DecodedV3ExactInputSingle, 'style'> & { style: 'tuple' | 'flat' }): `0x${string}` {
  if (p.style === 'tuple') {
    return encodeFunctionData({
      abi: V3_EXACT_INPUT_SINGLE_TUPLE_ABI as any,
      functionName: 'exactInputSingle',
      args: [{
        tokenIn: p.tokenIn,
        tokenOut: p.tokenOut,
        fee: p.fee,
        recipient: p.recipient,
        deadline: p.deadline,
        amountIn: p.amountIn,
        amountOutMinimum: p.amountOutMinimum,
        sqrtPriceLimitX96: p.sqrtPriceLimitX96,
      }],
    }) as `0x${string}`;
  }
  return encodeFunctionData({
    abi: V3_EXACT_INPUT_SINGLE_FLAT_ABI as any,
    functionName: 'exactInputSingle',
    args: [
      p.tokenIn,
      p.tokenOut,
      p.fee,
      p.recipient,
      p.deadline,
      p.amountIn,
      p.amountOutMinimum,
      p.sqrtPriceLimitX96,
    ],
  }) as `0x${string}`;
}

// Generic swap decoder result (common fields across all swap types)
type DecodedSwap = {
  amountIn: bigint;
  amountOutMinimum: bigint;
  tokenIn: Address;
  tokenOut: Address;
  deadline: bigint;
  // For re-encoding
  encode: (p: { amountIn: bigint; amountOutMinimum: bigint; deadline: bigint }) => `0x${string}`;
};

// V2 swapExactTokensForTokens (0x38ed1739)
const V2_SWAP_ABI = [
  {
    name: 'swapExactTokensForTokens',
    type: 'function',
    inputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'amountOutMin', type: 'uint256' },
      { name: 'path', type: 'address[]' },
      { name: 'to', type: 'address' },
      { name: 'deadline', type: 'uint256' },
    ],
  },
] as const;

// Algebra exactInputSingle (0x1679c792 for Nest Exchange)
const ALGEBRA_EXACT_INPUT_SINGLE_ABI = [
  {
    name: 'exactInputSingle',
    type: 'function',
    inputs: [{
      type: 'tuple',
      components: [
        { name: 'tokenIn', type: 'address' },
        { name: 'tokenOut', type: 'address' },
        { name: 'deployer', type: 'address' },
        { name: 'recipient', type: 'address' },
        { name: 'deadline', type: 'uint256' },
        { name: 'amountIn', type: 'uint256' },
        { name: 'amountOutMinimum', type: 'uint256' },
        { name: 'limitSqrtPrice', type: 'uint160' },
      ],
    }],
  },
] as const;

function decodeSwapGeneric(data: `0x${string}`): DecodedSwap | null {
  // Try V3 exactInputSingle (tuple)
  try {
    const d = decodeV3ExactInputSingle(data);
    if (d) {
      return {
        amountIn: d.amountIn,
        amountOutMinimum: d.amountOutMinimum,
        tokenIn: d.tokenIn,
        tokenOut: d.tokenOut,
        deadline: d.deadline,
        encode: (p) => {
          const out = { ...d, amountIn: p.amountIn, amountOutMinimum: p.amountOutMinimum, deadline: p.deadline };
          return encodeV3ExactInputSingle(out as any);
        },
      };
    }
  } catch {}

  // Try V2 swapExactTokensForTokens
  try {
    const decoded = decodeFunctionData({ abi: V2_SWAP_ABI as any, data });
    if (decoded.functionName === 'swapExactTokensForTokens') {
      const [amountIn, amountOutMin, path, to, deadline] = decoded.args as [bigint, bigint, Address[], Address, bigint];
      return {
        amountIn,
        amountOutMinimum: amountOutMin,
        tokenIn: path[0],
        tokenOut: path[path.length - 1],
        deadline,
        encode: (p) => encodeFunctionData({
          abi: V2_SWAP_ABI as any,
          functionName: 'swapExactTokensForTokens',
          args: [p.amountIn, p.amountOutMinimum, path, to, p.deadline],
        }) as `0x${string}`,
      };
    }
  } catch {}

  // Try Algebra exactInputSingle
  try {
    const decoded = decodeFunctionData({ abi: ALGEBRA_EXACT_INPUT_SINGLE_ABI as any, data });
    if (decoded.functionName === 'exactInputSingle') {
      const [params] = decoded.args as unknown as [{
        tokenIn: Address;
        tokenOut: Address;
        deployer: Address;
        recipient: Address;
        deadline: bigint;
        amountIn: bigint;
        amountOutMinimum: bigint;
        limitSqrtPrice: bigint;
      }];
      return {
        amountIn: params.amountIn,
        amountOutMinimum: params.amountOutMinimum,
        tokenIn: params.tokenIn,
        tokenOut: params.tokenOut,
        deadline: params.deadline,
        encode: (p) => encodeFunctionData({
          abi: ALGEBRA_EXACT_INPUT_SINGLE_ABI as any,
          functionName: 'exactInputSingle',
          args: [{
            ...params,
            amountIn: p.amountIn,
            amountOutMinimum: p.amountOutMinimum,
            deadline: p.deadline,
          }],
        }) as `0x${string}`,
      };
    }
  } catch {}

  return null;
}

function rescaleSwapCall(args: {
  data: `0x${string}`;
  scaleNum: bigint;
  scaleDen: bigint;
  newDeadline?: bigint;
  relaxSlippageBps?: number; // Additional slippage tolerance when resizing (default 0)
}): { data: `0x${string}`; decoded: DecodedSwap } | null {
  const { data, scaleNum, scaleDen, newDeadline, relaxSlippageBps = 0 } = args;
  const d = decodeSwapGeneric(data);
  if (!d) return null;
  const newAmountIn = mulDivFloor(d.amountIn, scaleNum, scaleDen);
  // Scale minOut proportionally, then apply additional slippage relaxation if requested
  let newMinOut = mulDivFloor(d.amountOutMinimum, scaleNum, scaleDen);
  if (relaxSlippageBps > 0 && newMinOut > 0n) {
    // Reduce minOut by relaxSlippageBps (e.g., 50 bps = 0.5% more slippage tolerance)
    const relaxFactor = BigInt(10_000 - relaxSlippageBps);
    newMinOut = (newMinOut * relaxFactor) / 10_000n;
  }
  const deadline = newDeadline ?? d.deadline;
  return {
    data: d.encode({ amountIn: newAmountIn, amountOutMinimum: newMinOut, deadline }),
    decoded: { ...d, amountIn: newAmountIn, amountOutMinimum: newMinOut, deadline },
  };
}

function rescaleV3ExactInputSingleCall(args: {
  data: `0x${string}`;
  scaleNum: bigint;
  scaleDen: bigint;
}): { data: `0x${string}`; decoded: DecodedV3ExactInputSingle } | null {
  const { data, scaleNum, scaleDen } = args;
  const d = decodeV3ExactInputSingle(data);
  if (!d) return null;
  const newAmountIn = mulDivFloor(d.amountIn, scaleNum, scaleDen);
  const newMinOut = mulDivFloor(d.amountOutMinimum, scaleNum, scaleDen);
  const out: DecodedV3ExactInputSingle = {
    ...d,
    amountIn: newAmountIn,
    amountOutMinimum: newMinOut,
  } as DecodedV3ExactInputSingle;
  return { data: encodeV3ExactInputSingle(out as any), decoded: out };
}

/**
 * Load cached pool metadata
 */
function loadCachedPoolMetadata(): Map<string, PoolMeta> {
  if (!existsSync(META_CACHE)) return new Map();
  try {
    const data = JSON.parse(readFileSync(META_CACHE, 'utf8')) as Array<{
      address: string;
      family: string;
      token0: string;
      token1: string;
      token0Decimals: number;
      token1Decimals: number;
      fee?: number;
      stable?: boolean;
      dexId?: string;
    }>;
    const map = new Map<string, PoolMeta>();
    for (const m of data) {
      map.set(m.address.toLowerCase(), {
        address: m.address.toLowerCase() as Address,
        family: m.family as any,
        token0: m.token0 as Address,
        token1: m.token1 as Address,
        token0Decimals: m.token0Decimals,
        token1Decimals: m.token1Decimals,
        fee: m.fee,
        stable: m.stable,
        dexId: m.dexId,
      });
    }
    return map;
  } catch {
    return new Map();
  }
}

/**
 * Get HYPE price from Core market
 */
async function getHypePriceFromCore(): Promise<number> {
  const net = (process.env.NET ?? 'mainnet') as 'mainnet' | 'testnet';
  const { rest } = endpoints(net);
  const httpc = new CoreHttp(`${rest}/info`, '');
  const market = new MarketData(httpc);
  const registry = new TokenRegistry(httpc);
  
  // Try HYPE/USDH first, then HYPE/USDC
  for (const stable of ['USDH', 'USDC']) {
    try {
      const bbo = await market.bestBidAskBySymbols('HYPE', stable, registry);
      return bbo.midPx;
    } catch {
      continue;
    }
  }
  throw new Error('Could not fetch HYPE price from Core market');
}

/**
 * Extract price from candidates.json (fallback)
 */
function getPriceFromCandidates(token: Address): number | null {
  if (!existsSync(CANDIDATES_FILE)) return null;
  try {
    // Candidate schema no longer contains notionalUsd; price derivation from candidates.json is disabled.
    // Keeping this hook for backward compatibility; return null to fall back to other sources.
    const _candidates = JSON.parse(readFileSync(CANDIDATES_FILE, 'utf8')) as unknown as ExecCandidate[];
    void _candidates;
  } catch {
    // Ignore errors
  }
  return null;
}

/**
 * Derive price from pool reserves (V2/Solidly)
 */
function derivePriceFromV2Reserves(
  token: Address,
  stableToken: Address,
  meta: PoolMeta,
  state: V2PoolState
): number | null {
  const tokenLower = token.toLowerCase();
  const stableLower = stableToken.toLowerCase();
  const isToken0 = meta.token0.toLowerCase() === tokenLower;
  const isStableToken0 = meta.token0.toLowerCase() === stableLower;
  
  if (isToken0 === isStableToken0) return null; // Same token
  
  const reserve0 = Number(state.reserve0) / Math.pow(10, meta.token0Decimals);
  const reserve1 = Number(state.reserve1) / Math.pow(10, meta.token1Decimals);
  
  if (reserve0 === 0 || reserve1 === 0) return null;
  
  // Stable price is $1
  if (isToken0) {
    // token is token0, stable is token1
    // price = (reserve1 / reserve0) * stablePrice = (reserve1 / reserve0) * 1
    return reserve1 / reserve0;
  } else {
    // token is token1, stable is token0
    // price = (reserve0 / reserve1) * stablePrice = (reserve0 / reserve1) * 1
    return reserve0 / reserve1;
  }
}

/**
 * Derive price from pool state (V3/Algebra)
 */
function derivePriceFromV3State(
  token: Address,
  stableToken: Address,
  meta: PoolMeta,
  state: V3PoolState
): number | null {
  const tokenLower = token.toLowerCase();
  const stableLower = stableToken.toLowerCase();
  const isToken0 = meta.token0.toLowerCase() === tokenLower;
  const isStableToken0 = meta.token0.toLowerCase() === stableLower;
  
  if (isToken0 === isStableToken0) return null; // Same token
  
  // sqrtPriceX96 = sqrt(price1/price0) * 2^96
  const sqrtPrice = Number(state.sqrtPriceX96) / Math.pow(2, 96);
  const priceRatio = sqrtPrice * sqrtPrice;
  
  // Adjust for decimals
  const decimalAdjust = Math.pow(10, meta.token0Decimals - meta.token1Decimals);
  const adjustedRatio = priceRatio * decimalAdjust;
  
  // Stable price is $1
  if (isToken0) {
    // token is token0, stable is token1
    // price0 = price1 / adjustedRatio = 1 / adjustedRatio
    return adjustedRatio > 0 ? 1 / adjustedRatio : null;
  } else {
    // token is token1, stable is token0
    // price1 = price0 * adjustedRatio = 1 * adjustedRatio
    return adjustedRatio;
  }
}

/**
 * Hybrid price fetching: Core market → On-chain quoter → Pool reserves → Candidates.json
 */
async function fetchTokenPriceUsd(
  token: Address,
  publicClient: PublicClient
): Promise<number> {
  const tokenLower = token.toLowerCase();
  
  // 1. Stables = $1
  if (STABLECOINS[tokenLower]) {
    return 1.0;
  }
  
  // 2. WHYPE = HYPE price from Core market
  if (tokenLower === WHYPE) {
    try {
      const hypePrice = await getHypePriceFromCore();
      console.log(`  WHYPE price from Core: $${hypePrice.toFixed(4)}`);
      return hypePrice;
    } catch (e) {
      console.warn(`  Failed to get HYPE price from Core: ${e}`);
      // Fall through to other methods
    }
  }
  
  // 3. Find pool with stablecoin (from cached metadata)
  const poolMetadata = loadCachedPoolMetadata();
  let stablePool: { meta: PoolMeta; stableToken: Address } | null = null;
  
  for (const [addr, meta] of poolMetadata) {
    const t0 = meta.token0.toLowerCase();
    const t1 = meta.token1.toLowerCase();
    
    if (t0 === tokenLower && STABLECOINS[t1]) {
      stablePool = { meta, stableToken: meta.token1 };
      break;
    } else if (t1 === tokenLower && STABLECOINS[t0]) {
      stablePool = { meta, stableToken: meta.token0 };
      break;
    }
  }
  
  if (stablePool) {
    // 3a. Try on-chain quoter first
    try {
      // Get token decimals for amountIn
      const tokenMeta = getTokenMetadata(token);
      const tokenDecimals = tokenMeta?.decimals ?? 18;
      const amountIn = parseUnits('1', tokenDecimals); // 1 token
      
      const batchResult = await readPoolStatesBatch(publicClient, [stablePool.meta]);
      const poolState = batchResult.states.get(stablePool.meta.address);
      
      if (poolState) {
        const quote = quoteExactIn(stablePool.meta, poolState, token, amountIn);
        if (quote && quote.amountOut > 0n) {
          const stableDecimals = stablePool.stableToken.toLowerCase() === stablePool.meta.token0.toLowerCase()
            ? stablePool.meta.token0Decimals
            : stablePool.meta.token1Decimals;
          const amountOutHuman = Number(quote.amountOut) / Math.pow(10, stableDecimals);
          // Stable = $1, so price = amountOut (in stable) = amountOutHuman
          console.log(`  Price from quoter: $${amountOutHuman.toFixed(4)}`);
          return amountOutHuman;
        }
      }
    } catch (e) {
      console.warn(`  Quoter failed: ${e}`);
    }
    
    // 3b. Fallback: Derive from pool reserves
    try {
      const batchResult = await readPoolStatesBatch(publicClient, [stablePool.meta]);
      const poolState = batchResult.states.get(stablePool.meta.address);
      
      if (poolState) {
        let price: number | null = null;
        if (poolState.family === 'univ2' || poolState.family === 'solidly') {
          price = derivePriceFromV2Reserves(token, stablePool.stableToken, stablePool.meta, poolState as V2PoolState);
        } else if (poolState.family === 'univ3' || poolState.family === 'algebra') {
          price = derivePriceFromV3State(token, stablePool.stableToken, stablePool.meta, poolState as V3PoolState);
        }
        
        if (price && price > 0 && isFinite(price)) {
          console.log(`  Price from reserves: $${price.toFixed(4)}`);
          return price;
        }
      }
    } catch (e) {
      console.warn(`  Reserve derivation failed: ${e}`);
    }
  }
  
  // 4. Final fallback: Extract from candidates.json
  const candidatePrice = getPriceFromCandidates(token);
  if (candidatePrice) {
    console.log(`  Price from candidates.json: $${candidatePrice.toFixed(4)}`);
    return candidatePrice;
  }
  
  // If all methods fail, throw error (but user said not to stop, so we should return a default?)
  // Actually, user said accuracy isn't critical, so we could return 0 or a default
  // But for calldata correctness, we need SOME price. Let's throw but with helpful message.
  throw new Error(`Could not determine price for token ${tokenLower.slice(0, 10)}... using any method. Please use --amountIn instead.`);
}

// Configuration
const USE_DAEMON = process.env.USE_DAEMON !== 'false'; // Default to true

// Contract address (override via env: ARB_CONTRACT / ARB_CONTRACT_ADDRESS / SIMPLE_ARBITRAGE_ADDRESS)
const ARB_CONTRACT = getArbContractAddress() as `0x${string}`;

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
  profile?: ReturnType<typeof getProfileByKey>; // Include profile for encoding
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
  // BUT: For dynamic fee pools (Ramses V3), always re-read fee from pool
  if (profileKey && cachedMetadata) {
    const profile = getProfileByKey(profileKey);
    const router = profile.router as Address;
    const routerType = ROUTER_TYPES[router.toLowerCase()] || ROUTER_TYPES[router];
    
    if (!routerType) {
      throw new Error(`Unknown router type for ${router} (profile: ${profileKey})`);
    }
    
    // Check if this is a dynamic fee pool (Ramses V3)
    const isDynamicFee = (profile.meta?.dynamicFee === true);
    
    let fee = cachedMetadata.fee;
    // For dynamic fee pools, always re-read fee from pool
    if (isDynamicFee) {
      try {
        fee = Number(await publicClient.readContract({ address: pool, abi: POOL_ABI, functionName: 'fee' }));
      } catch (e) {
        // If fee read fails, use cached fee as fallback
        console.log(`  ⚠️  Could not read dynamic fee from pool, using cached: ${fee}`);
      }
    }
    
    console.log(`  [CACHE] Using cached: ${profileKey}${isDynamicFee ? ' (re-read fee for dynamic pool)' : ''}`);
    return {
      address: pool,
      token0: cachedMetadata.token0 as Address,
      token1: cachedMetadata.token1 as Address,
      fee,
      tickSpacing: cachedMetadata.tickSpacing,
      stable: cachedMetadata.stable,
      profileKey,
      router,
      routerType,
      profile, // Include profile for encoding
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
    profile, // Include profile for encoding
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
      }, poolInfo.profile); // Pass profile to use v3RouterVariant for correct encoding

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
  // ═══════════════════════════════════════════════════════════════════════════════
  // SCANNER MODE: Load from candidates.json
  // ═══════════════════════════════════════════════════════════════════════════════
  
  if (hasFlag('from-scanner')) {
    const candidates = loadCandidates() as ExecCandidate[];
    
    if (candidates.length === 0) {
      console.log('❌ No candidates found in cache');
      console.log('\nRun scanner to find opportunities:');
      console.log('  npx tsx src/scan-arb-v2.ts --scan --json');
      process.exit(1);
    }
    
    // Sort by net profit (descending)
    const sorted = [...candidates].sort((a, b) => b.netProfitBps - a.netProfitBps);
    
    // Select candidate
    const indexArg = arg('index');
    let candidate: ExecCandidate;
    
    if (indexArg !== undefined) {
      const index = parseInt(indexArg);
      if (isNaN(index) || index < 0 || index >= candidates.length) {
        console.error(`❌ Invalid index: ${indexArg} (must be 0-${candidates.length - 1})`);
        process.exit(1);
      }
      candidate = candidates[index];
    } else {
      // Default: best opportunity
      candidate = sorted[0];
    }
    
    console.log('═'.repeat(60));
    console.log('SCANNER MODE - Loading from candidates.json');
    console.log('═'.repeat(60));
    console.log(`  Candidates: ${candidates.length}`);
    console.log(`  Pair: ${candidate.pairKey}`);
    console.log(`  Steps: ${candidate.steps.length}`);
    if (candidate.refPool) console.log(`  Ref pool: ${candidate.refPool}`);
    console.log(`  Profit (est): ${candidate.netProfitBps.toFixed(2)} bps ($${candidate.netProfitUsd.toFixed(4)})`);
    console.log(`  Deadline: ${candidate.deadline}`);

    // Disable USD sizing in scanner mode
    const amountInUsdArg = arg('amountInUsd');
    if (amountInUsdArg) {
      throw new Error('--amountInUsd is not supported in --from-scanner mode. Use --amountHype or --maxAmountHype instead.');
    }

    // Setup clients first (needed for rebuild)
    const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
    const pk = process.env.PRIVATE_KEY || process.env.PK;
    if (!pk) throw new Error('PRIVATE_KEY required');

    const chain = defineChain({
      id: 999,
      name: 'HyperEVM',
      nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
      rpcUrls: { default: { http: [rpc] } },
      contracts: {
        multicall3: {
          address: '0xcA11bde05977b3631167028862bE2a173976CA11',
        },
      },
    });

    const account = privateKeyToAccount(pk as `0x${string}`);
    const publicClient = createPublicClient({ chain, transport: http(rpc) });
    const walletClient = createWalletClient({ account, chain, transport: http(rpc) });

    // Parse new HYPE-based sizing flags
    const amountHypeArg = arg('amountHype');
    const maxAmountHypeArg = arg('maxAmountHype');
    const minProfitHypeArg = arg('minProfitHype');
    const slippageBpsArg = arg('slippageBps');
    const slippageBps = slippageBpsArg ? parseInt(slippageBpsArg) : 30; // Default 30 bps
    const fastResize = hasFlag('fast-resize');
    const simulateOnly = hasFlag('simulate-only');

    // Compute execution size (HYPE)
    let targetHypeIn: bigint = BigInt(candidate.amountHypeIn);
    const originalHypeIn = targetHypeIn;

    if (amountHypeArg) {
      targetHypeIn = parseUnits(amountHypeArg, 18);
    } else if (maxAmountHypeArg) {
      const cap = parseUnits(maxAmountHypeArg, 18);
      targetHypeIn = targetHypeIn > cap ? cap : targetHypeIn;
    }

    if (targetHypeIn <= 0n) {
      throw new Error(`invalid target size: ${targetHypeIn.toString()}`);
    }

    // Rebuild vs scale-only
    let wasRebuilt = false;
    let wasFastResized = false;
    const minProfitHypeWei = minProfitHypeArg ? parseUnits(minProfitHypeArg, 18) : undefined;

    if (targetHypeIn !== originalHypeIn || minProfitHypeWei !== undefined) {
      if (fastResize) {
        // Unsafe proportional scaling (legacy behavior)
        wasFastResized = true;
        console.log(`\n⚠️  FAST-RESIZE (unsafe): scaling candidate proportionally`);
        const scaleNum = targetHypeIn;
        const scaleDen = originalHypeIn;
        const prevMinProfit = BigInt(candidate.minHypeProfit);
        const newMinProfit = mulDivFloor(prevMinProfit, scaleNum, scaleDen);
        const newDeadline = BigInt(Math.floor(Date.now() / 1000) + 300);
        const relaxSlippageBps = 50;

        const decodedSteps = candidate.steps.map((s, i) => {
          const r = rescaleSwapCall({ data: s.data, scaleNum, scaleDen, newDeadline, relaxSlippageBps });
          if (!r) {
            throw new Error(
              `fast-resize: unsupported step calldata at index ${i} (selector ${s.data.slice(0, 10)}). Supported: V3 exactInputSingle, V2 swapExactTokensForTokens, Algebra exactInputSingle`
            );
          }
          return { original: s, decoded: r.decoded, rescaledData: r.data };
        });

        for (let i = 0; i + 1 < decodedSteps.length; i++) {
          const a = decodedSteps[i].decoded;
          const b = decodedSteps[i + 1].decoded;
          if (a.tokenOut.toLowerCase() === b.tokenIn.toLowerCase()) {
            const updatedAmountIn = a.amountOutMinimum;
            const updatedMinOut = b.amountOutMinimum;
            decodedSteps[i + 1].decoded = { ...b, amountIn: updatedAmountIn };
            decodedSteps[i + 1].rescaledData = b.encode({ amountIn: updatedAmountIn, amountOutMinimum: updatedMinOut, deadline: b.deadline });
          }
        }

        const newSteps = decodedSteps.map(({ original, rescaledData }) => ({
          ...original,
          data: rescaledData,
        }));

        candidate = {
          ...candidate,
          amountHypeIn: targetHypeIn.toString(),
          minHypeProfit: (minProfitHypeWei ?? newMinProfit).toString(),
          deadline: Number(newDeadline),
          steps: newSteps,
        };
      } else {
        // Safe rebuild (default): re-quote and re-encode via adapters
        wasRebuilt = true;
        console.log(`\n🔨 REBUILD: re-quoting and re-encoding at new size`);
        const poolMetas = loadPoolMetadata();
        if (poolMetas.size === 0) {
          throw new Error('pool metadata cache not found. Run scanner first to populate metadata.');
        }

        candidate = await rebuildCandidateAtHypeSize(candidate, {
          arbContract: ARB_CONTRACT,
          publicClient,
          newAmountHypeIn: targetHypeIn,
          deadlineSec: 20,
          minProfitHypeWei,
          slippageBps,
          poolMetas,
        });
        if (slippageBpsArg) {
          console.log(`  Using custom slippage tolerance: ${slippageBps} bps`);
        }
      }
    }

    // Log sizing info
    if (targetHypeIn !== originalHypeIn) {
      console.log(`\n💵 Size override:`);
      console.log(`  Original: ${formatUnits(originalHypeIn, 18)} HYPE`);
      console.log(`  Target: ${formatUnits(targetHypeIn, 18)} HYPE`);
      if (wasRebuilt) {
        console.log(`  Method: rebuilt (re-quoted + re-encoded)`);
      } else if (wasFastResized) {
        console.log(`  Method: fast-resize (unsafe proportional scaling)`);
      }
    }

    // Log steps summary
    console.log(`\n📋 Steps (${candidate.steps.length}):`);
    for (let i = 0; i < candidate.steps.length; i++) {
      const s = candidate.steps[i];
      const selector = s.data.slice(0, 10);
      console.log(`  ${i}: target=${s.target.slice(0, 10)}… selector=${selector} value=${s.value}`);
    }

    // Handle --allowLoss flag (for testing: bypass minHypeProfit check)
    const allowLoss = arg('allowLoss', 'false') === 'true' || hasFlag('allowLoss');
    if (allowLoss) {
      console.log(`\n⚠️  allowLoss=true - setting minHypeProfit=0 (testing mode)`);
      candidate = {
        ...candidate,
        minHypeProfit: '0',
      };
    }

    // Always simulate before sending (unless user explicitly disables)
    const dryRun = hasFlag('dry-run');
    const simulate = hasFlag('simulate') || !simulateOnly; // Default to true unless simulate-only
    const verbose = hasFlag('verbose');

    // Diagnostic: decode and show step amounts with correct decimals
    if (verbose) {
      console.log(`\n🔍 Step amounts (decoded from calldata):`);
      const poolMetas = loadPoolMetadata();
      for (let i = 0; i < candidate.steps.length; i++) {
        const step = candidate.steps[i];
        try {
          const decoded = decodeSwapGeneric(step.data);
          if (decoded) {
            const leg = candidate.plan?.legs?.[i];
            if (leg) {
              // Get token decimals from pool metadata
              const poolMeta = poolMetas.get(leg.pool.toLowerCase());
              let decimalsIn = 18; // Default
              let decimalsOut = 18; // Default
              if (poolMeta) {
                if (decoded.tokenIn.toLowerCase() === poolMeta.token0.toLowerCase()) {
                  decimalsIn = poolMeta.token0Decimals;
                  decimalsOut = poolMeta.token1Decimals;
                } else if (decoded.tokenIn.toLowerCase() === poolMeta.token1.toLowerCase()) {
                  decimalsIn = poolMeta.token1Decimals;
                  decimalsOut = poolMeta.token0Decimals;
                }
              }
              
              console.log(`  Step ${i} (${leg.kind}):`);
              console.log(`    tokenIn: ${decoded.tokenIn.slice(0, 10)}... (${decimalsIn} decimals)`);
              console.log(`    tokenOut: ${decoded.tokenOut.slice(0, 10)}... (${decimalsOut} decimals)`);
              console.log(`    amountIn: ${formatUnits(decoded.amountIn, decimalsIn)}`);
              console.log(`    minOut: ${formatUnits(decoded.amountOutMinimum, decimalsOut)}`);
              if (i > 0) {
                const prevDecoded = decodeSwapGeneric(candidate.steps[i - 1].data);
                if (prevDecoded) {
                  const prevLeg = candidate.plan?.legs?.[i - 1];
                  let prevDecimalsOut = 18;
                  if (prevLeg) {
                    const prevPoolMeta = poolMetas.get(prevLeg.pool.toLowerCase());
                    if (prevPoolMeta) {
                      if (prevDecoded.tokenOut.toLowerCase() === prevPoolMeta.token0.toLowerCase()) {
                        prevDecimalsOut = prevPoolMeta.token0Decimals;
                      } else if (prevDecoded.tokenOut.toLowerCase() === prevPoolMeta.token1.toLowerCase()) {
                        prevDecimalsOut = prevPoolMeta.token1Decimals;
                      }
                    }
                  }
                  const chainOk = decoded.amountIn <= prevDecoded.amountOutMinimum;
                  console.log(`    chained from step ${i - 1}: ${chainOk ? '✅' : '❌'} (prev minOut: ${formatUnits(prevDecoded.amountOutMinimum, prevDecimalsOut)})`);
                }
              }
            } else {
              console.log(`  Step ${i}: (no plan metadata)`);
              console.log(`    amountIn: ${formatUnits(decoded.amountIn, 18)} (assuming 18 decimals)`);
              console.log(`    minOut: ${formatUnits(decoded.amountOutMinimum, 18)} (assuming 18 decimals)`);
            }
          }
        } catch (e) {
          console.log(`  Step ${i}: decode error: ${e}`);
        }
      }
    }

    if (dryRun) {
      console.log('\n🔍 DRY RUN - Candidate constraints:');
      console.log(`  amountHypeIn=${candidate.amountHypeIn}`);
      console.log(`  minHypeProfit=${candidate.minHypeProfit}`);
      console.log(`  steps=${candidate.steps.length}`);
    }

    if (simulate && !dryRun) {
      console.log('\n🧪 SIMULATE - Preflight eth_call of executeStepsFromHype');
      const uniqTargets = Array.from(new Set(candidate.steps.map((s) => s.target.toLowerCase())));
      for (const t of uniqTargets) {
        const allowed = await publicClient.readContract({
          address: ARB_CONTRACT as Address,
          abi: ARB_SIM_ABI,
          functionName: 'isRouterAllowed',
          args: [t as Address],
        });
        console.log(`  isRouterAllowed(${t}) = ${allowed}`);
      }

      const steps = candidate.steps.map((s) => ({
        target: s.target as Address,
        value: BigInt(s.value),
        data: s.data,
      }));

      try {
        const result = await publicClient.simulateContract({
          address: ARB_CONTRACT as Address,
          abi: ARB_SIM_ABI,
          functionName: 'executeStepsFromHype',
          args: [steps, BigInt(candidate.minHypeProfit), BigInt(candidate.deadline)],
          value: BigInt(candidate.amountHypeIn),
          account,
        });
        console.log(`  ✅ simulation ok`);
        if (result.request.gas) {
          console.log(`  Gas estimate: ${result.request.gas.toString()}`);
        }
      } catch (e: any) {
        console.log(`  ❌ simulation revert: ${e?.shortMessage ?? e?.message ?? String(e)}`);
        if (e?.cause?.reason) console.log(`  reason: ${e.cause.reason}`);
        
        // Try to decode SwapFailed error
        if (e?.data || e?.cause?.data) {
          const errorData = e?.data || e?.cause?.data;
          try {
            const decoded = decodeErrorResult({
              abi: ARB_SIM_ABI as any,
              data: errorData as `0x${string}`,
            });
            if (decoded.errorName === 'SwapFailed') {
              const [swapIndex, returnData] = decoded.args as [number, `0x${string}`];
              // Contract uses 1-indexed swapIndex (i + 1), convert to 0-indexed
              const stepIndex = swapIndex - 1;
              console.log(`\n  ❌ SwapFailed at step ${swapIndex} (0-indexed: ${stepIndex}, step ${swapIndex} of ${candidate.steps.length})`);
              
              // Show step details
              if (stepIndex >= 0 && stepIndex < candidate.steps.length && candidate.steps[stepIndex]) {
                const step = candidate.steps[stepIndex];
                console.log(`  Step ${stepIndex} details:`);
                console.log(`    target: ${step.target}`);
                console.log(`    selector: ${step.data.slice(0, 10)}`);
                if (candidate.plan?.legs?.[stepIndex]) {
                  const leg = candidate.plan.legs[stepIndex];
                  console.log(`    leg: ${leg.kind}`);
                  console.log(`    tokenIn: ${leg.tokenIn.slice(0, 10)}...`);
                  console.log(`    tokenOut: ${leg.tokenOut.slice(0, 10)}...`);
                  console.log(`    pool: ${leg.pool}`);
                  
                  // Decode the swap call to show amountIn and minOut
                  try {
                    const decodedSwap = decodeSwapGeneric(step.data);
                    if (decodedSwap) {
                      console.log(`    amountIn: ${formatUnits(decodedSwap.amountIn, 18)} (decoded from calldata)`);
                      console.log(`    minOut: ${formatUnits(decodedSwap.amountOutMinimum, 18)} (decoded from calldata)`);
                    }
                  } catch {
                    // Ignore decode errors
                  }
                }
              }
              
              // If this is step 2+, show what step 1 guaranteed
              if (stepIndex > 0 && candidate.plan?.legs?.[stepIndex - 1]) {
                const prevStep = candidate.steps[stepIndex - 1];
                try {
                  const prevDecoded = decodeSwapGeneric(prevStep.data);
                  if (prevDecoded) {
                    console.log(`\n  Previous step (${stepIndex - 1}) guaranteed:`);
                    console.log(`    minOut: ${formatUnits(prevDecoded.amountOutMinimum, 18)}`);
                    console.log(`    This step's amountIn should be ≤ this value`);
                  }
                } catch {
                  // Ignore
                }
              }
              
              if (returnData === '0x' || returnData.length <= 4) {
                console.log(`  Router returnData: empty (likely a revert without message)`);
                console.log(`  Possible causes:`);
                console.log(`    - Slippage tolerance too tight (minOut not met)`);
                console.log(`    - Insufficient liquidity at this size`);
                console.log(`    - Pool state changed since candidate was built`);
                console.log(`    - Trade no longer profitable at this size`);
              } else if (returnData.length > 4 && returnData.slice(0, 10) === '0x08c379a0') {
                try {
                  const routerError = decodeErrorResult({
                    abi: [{ name: 'Error', type: 'error', inputs: [{ name: 'message', type: 'string' }] }] as any,
                    data: returnData as `0x${string}`,
                  });
                  const errorMsg = routerError.args[0] as string;
                  console.log(`  Router error: "${errorMsg}"`);
                  
                  if (errorMsg === 'Too little received' || errorMsg.includes('slippage') || errorMsg.includes('minimum') || errorMsg.includes('INSUFFICIENT_OUTPUT')) {
                    console.log(`\n  💡 Slippage issue detected:`);
                    console.log(`    - The router's minOut requirement was not met`);
                    console.log(`    - Current slippage tolerance: ${slippageBps} bps`);
                    
                    // Diagnostic: re-quote the failing step to see if pool state changed
                    if (candidate.plan?.legs?.[stepIndex] && candidate.steps[stepIndex]) {
                      const leg = candidate.plan.legs[stepIndex];
                      const failingStep = candidate.steps[stepIndex];
                      try {
                        const decodedSwap = decodeSwapGeneric(failingStep.data);
                        if (decodedSwap) {
                          const poolMetas = loadPoolMetadata();
                          const poolMeta = poolMetas.get(leg.pool.toLowerCase());
                          if (poolMeta) {
                            // Get token decimals for proper formatting
                            const tokenInDecimals = leg.tokenIn.toLowerCase() === poolMeta.token0.toLowerCase() 
                              ? poolMeta.token0Decimals 
                              : poolMeta.token1Decimals;
                            const tokenOutDecimals = leg.tokenOut.toLowerCase() === poolMeta.token0.toLowerCase()
                              ? poolMeta.token0Decimals
                              : poolMeta.token1Decimals;
                            
                            const { states } = await readPoolStatesBatch(publicClient, [poolMeta]);
                            const poolState = states.get(leg.pool.toLowerCase() as Address);
                            if (poolState) {
                              const freshQuote = quoteExactIn(poolMeta, poolState, leg.tokenIn as Address, decodedSwap.amountIn);
                              if (freshQuote) {
                                const freshMinOut = (freshQuote.amountOut * BigInt(10_000 - slippageBps)) / 10_000n;
                                const meetsMinOut = freshQuote.amountOut >= decodedSwap.amountOutMinimum;
                                console.log(`\n  🔍 Pool state check (right now):`);
                                console.log(`    Pool: ${leg.pool.slice(0, 10)}...`);
                                console.log(`    TokenIn: ${leg.tokenIn.slice(0, 10)}... (${tokenInDecimals} decimals)`);
                                console.log(`    TokenOut: ${leg.tokenOut.slice(0, 10)}... (${tokenOutDecimals} decimals)`);
                                console.log(`    AmountIn: ${formatUnits(decodedSwap.amountIn, tokenInDecimals)}`);
                                console.log(`    Quoted output: ${formatUnits(freshQuote.amountOut, tokenOutDecimals)}`);
                                console.log(`    Required minOut: ${formatUnits(decodedSwap.amountOutMinimum, tokenOutDecimals)}`);
                                console.log(`    Fresh minOut (${slippageBps}bps): ${formatUnits(freshMinOut, tokenOutDecimals)}`);
                                console.log(`    Meets requirement: ${meetsMinOut ? '✅' : '❌'}`);
                                if (!meetsMinOut) {
                                  const shortfall = decodedSwap.amountOutMinimum - freshQuote.amountOut;
                                  const shortfallBps = Number((shortfall * 10_000n) / decodedSwap.amountOutMinimum);
                                  console.log(`    Shortfall: ${formatUnits(shortfall, tokenOutDecimals)} (${shortfallBps} bps)`);
                                  const suggestedSlippage = slippageBps + Math.max(20, shortfallBps + 10);
                                  console.log(`    💡 Pool state changed since rebuild - try: --slippageBps=${suggestedSlippage}`);
                                } else {
                                  console.log(`    ⚠️  Pool state is OK, but swap still failed. Possible causes:`);
                                  console.log(`       - Router-specific slippage handling`);
                                  console.log(`       - Fee changes (dynamic fees)`);
                                  console.log(`       - Rounding differences`);
                                }
                              } else {
                                console.log(`\n  ⚠️  Could not quote swap (pool may have insufficient liquidity)`);
                              }
                            } else {
                              console.log(`\n  ⚠️  Could not read pool state for diagnostic`);
                            }
                          } else {
                            console.log(`\n  ⚠️  Pool metadata not found for diagnostic`);
                          }
                        }
                      } catch (diagError: any) {
                        console.log(`\n  ⚠️  Diagnostic error: ${diagError?.message ?? String(diagError)}`);
                      }
                    }
                    
                    console.log(`\n  💡 Suggestions:`);
                    console.log(`    - Try increasing slippage: --slippageBps=${slippageBps + 20} (or higher)`);
                    if (targetHypeIn !== originalHypeIn) {
                      const currentSize = Number(formatUnits(targetHypeIn, 18));
                      console.log(`    - Or use a slightly larger size: --maxAmountHype=${(currentSize * 1.1).toFixed(2)}`);
                    }
                  }
                } catch {
                  console.log(`  Router returnData: ${returnData.slice(0, 100)}${returnData.length > 100 ? '...' : ''}`);
                }
              } else {
                console.log(`  Router returnData: ${returnData.slice(0, 100)}${returnData.length > 100 ? '...' : ''}`);
                if (returnData.length > 4) {
                  const routerError = returnData.slice(0, 10);
                  console.log(`  Router error selector: ${routerError}`);
                }
              }
            } else {
              const safeArgs = decoded.args.map((arg: any) => {
                if (typeof arg === 'bigint') return arg.toString();
                if (typeof arg === 'object' && arg !== null) {
                  const obj: any = {};
                  for (const [k, v] of Object.entries(arg)) {
                    obj[k] = typeof v === 'bigint' ? v.toString() : v;
                  }
                  return obj;
                }
                return arg;
              });
              console.log(`  Error: ${decoded.errorName}`);
              console.log(`  Args:`, safeArgs);
            }
          } catch (decodeErr) {
            if (typeof errorData === 'string') {
              console.log(`  raw error data: ${errorData.slice(0, 200)}${errorData.length > 200 ? '...' : ''}`);
            } else {
              console.log(`  error data: ${JSON.stringify(errorData, (key, value) =>
                typeof value === 'bigint' ? value.toString() : value
              , 2).slice(0, 500)}`);
            }
          }
        }
        if (!simulateOnly) {
          console.log('\n❌ Simulation failed. Aborting execution.');
          process.exit(1);
        }
      }
    }

    // simulate-only mode: exit after simulation
    if (simulateOnly) {
      console.log('\n✅ Simulation-only mode: not broadcasting transaction');
      process.exit(0);
    }

    // Execute directly from candidate
    const execOpts: import('@amm-arb-bot/core').ExecuteCandidateOptions = {
      arbContract: ARB_CONTRACT as Address,
      account,
      chain,
      dryRun: false, // Already handled simulation above
    };

    const res = await executeCandidateFromHype({ publicClient, walletClient }, candidate, execOpts);

    if (res.dryRun) {
      console.log(`\nWould call: to=${res.to}, value=${res.value.toString()}, data=${res.data.slice(0, 66)}...`);
      return;
    }

    console.log(`\nTx sent: ${res.txHash}`);
    return;
  }
  
  // ═══════════════════════════════════════════════════════════════════════════════
  // NORMAL EXECUTION
  // ═══════════════════════════════════════════════════════════════════════════════
  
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
  const amountInStr = arg('amountIn');           // Token amount (e.g., 9.2 WHYPE)
  const amountInRawArg = arg('amountInRaw');     // Raw wei from scanner
  const amountInUsdArg = arg('amountInUsd');     // USD amount (e.g., 250)
  const minProfitStr = arg('minProfit', '0');
  const simulate = arg('simulate', 'false') === 'true';
  const useContractBalance = arg('useContractBalance', 'false') === 'true';
  const allowLoss = arg('allowLoss', 'false') === 'true' || hasFlag('allowLoss');

  if (!pool1 || !pool2 || !tokenIn || !tokenMid || (!amountInStr && !amountInRawArg && !amountInUsdArg)) {
    console.log(`
Usage:
  Manual mode:
  npx tsx src/arb-execute.ts \\
    --pool1=0x... --pool2=0x... \\
    --tokenIn=0x... --tokenMid=0x... [--tokenOut=0x...] \\
      --amountIn=100 [--minProfit=0.5]       # Token amount (100 WHYPE)
    
    npx tsx src/arb-execute.ts \\
      --pool1=0x... --pool2=0x... \\
      --tokenIn=0x... --tokenMid=0x... \\
      --amountInUsd=250 [--minProfit=0.5]    # USD amount (fetches price)
  
  Scanner mode:
    npx tsx src/arb-execute.ts --from-scanner                    # Execute best opportunity (uses candidate's size)
    npx tsx src/arb-execute.ts --from-scanner --index=2         # Execute specific one
    npx tsx src/arb-execute.ts --from-scanner --amountInUsd=25  # Override with custom USD amount
    npx tsx src/arb-execute.ts --from-scanner --dry-run         # Show command without executing

For circular arb (A → B → A), omit --tokenOut (defaults to tokenIn)

Options:
  --amountIn=100              Token amount (e.g., 100 WHYPE)
  --amountInUsd=250           USD amount (auto-converts using live price)
  --simulate=true             Dry run without executing
  --useContractBalance=true   Use tokens already in contract (executeArbitrage)
  --allowLoss=true            Allow unprofitable trades (for testing only!)
`);
    process.exit(1);
  }

  const actualTokenOut = tokenOut || tokenIn; // Circular arb by default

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
  console.log(`Contract: ${ARB_CONTRACT}`);
  if (process.env.ARB_CONTRACT) {
    console.log(`  (Using ARB_CONTRACT env var: ${process.env.ARB_CONTRACT})`);
  } else {
    console.log(`  (Using default: ${ARB_CONTRACT})`);
  }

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

  // Support raw wei, decimal token amounts, or USD amounts
  let amountIn: bigint;
  
  if (amountInRawArg) {
    // Raw wei from scanner
    amountIn = BigInt(amountInRawArg);
    console.log(`  Using raw amount: ${formatUnits(amountIn, decimalsIn)} ${symbolIn}`);
  } else if (amountInUsdArg) {
    // USD amount - need to fetch price and convert
    const usdAmount = parseFloat(amountInUsdArg);
    console.log(`\n💵 Converting $${usdAmount} to ${symbolIn}...`);
    
    const tokenPrice = await fetchTokenPriceUsd(tokenIn, publicClient);
    if (!tokenPrice || tokenPrice <= 0) {
      throw new Error(`Could not fetch price for ${symbolIn} (${tokenIn}). Use --amountIn instead.`);
    }
    
    const tokenAmount = usdAmount / tokenPrice;
    amountIn = parseUnits(tokenAmount.toFixed(decimalsIn), decimalsIn);
    
    console.log(`  ${symbolIn} price: $${tokenPrice.toFixed(4)}`);
    console.log(`  $${usdAmount} = ${tokenAmount.toFixed(6)} ${symbolIn}`);
    console.log(`  Raw: ${amountIn.toString()}`);
  } else {
    // Token amount
    amountIn = parseUnits(amountInStr!, decimalsIn);
  }
  
  const minProfit = parseUnits(minProfitStr!, decimalsOut);

  const isCircular = tokenIn.toLowerCase() === actualTokenOut.toLowerCase();
  console.log(`\nTrade Path: ${symbolIn} → ${symbolMid} → ${symbolOut}${isCircular ? ' (circular)' : ''}`);
  console.log(`Amount In: ${formatUnits(amountIn, decimalsIn)} ${symbolIn}`);
  console.log(`Min Profit: ${minProfitStr} ${symbolOut}`);
  if (allowLoss) console.log(`Allow Loss: YES (testing mode)`);
  console.log(`Source: ${useContractBalance ? 'Contract balance' : 'Your wallet'} (${useContractBalance ? 'executeArbitrage' : 'executeArbitrageWithTransfer'})`);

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

  // Quote swap 1 to get expected output
  const quoteStart = Date.now();
  console.log('\n📊 Quoting swap 1...');
  
  let expectedMidAmount: bigint;
  try {
    expectedMidAmount = await quoteSwap(publicClient, poolInfo1, tokenIn, tokenMid, amountIn);
    console.log(`   Expected output: ${formatUnits(expectedMidAmount, decimalsMid)} ${symbolMid}`);
  } catch (e: any) {
    console.log(`\n❌ QUOTE FAILED - Cannot proceed without accurate quote!`);
    console.log(`   Error: ${e.message || e}`);
    console.log(`\n   Without an accurate quote, swap 2 will fail.`);
    console.log(`   Please verify:`);
    console.log(`   1. Pool has sufficient liquidity`);
    console.log(`   2. Quoter address is correct for this DEX`);
    console.log(`   3. Token pair exists in this pool`);
    throw new Error(`Quote failed for swap 1: ${e.message || e}`);
  }
  
  // Apply tiny buffer (0.1% = 10 bps) to account for quoter rounding vs actual swap output
  // Quoters can be slightly optimistic due to rounding differences, so we use 99.9% of quoted amount
  // This is NOT for slippage (both swaps are atomic), just for rounding safety
  const swap2Amount = (expectedMidAmount * 9990n) / 10000n;
  console.log(`   Swap 2 input: ${formatUnits(swap2Amount, decimalsMid)} ${symbolMid} (99.9% of quoted to account for rounding)`);
  
  // CRITICAL: Quote swap 2 to validate it can execute before encoding
  // This catches issues like "STF" errors before sending the transaction
  console.log('\n📊 Quoting swap 2...');
  let expectedOutAmount: bigint;
  try {
    expectedOutAmount = await quoteSwap(publicClient, poolInfo2, tokenMid, actualTokenOut, swap2Amount);
    console.log(`   Expected output: ${formatUnits(expectedOutAmount, decimalsOut)} ${symbolOut}`);
  } catch (e: any) {
    console.log(`\n❌ SWAP 2 QUOTE FAILED - Cannot proceed!`);
    console.log(`   Error: ${e.message || e}`);
    console.log(`\n   This indicates swap 2 would fail with the calculated input amount.`);
    console.log(`   Possible causes:`);
    console.log(`   1. Quoter is optimistic - swap would move price too far (STF error)`);
    console.log(`   2. Pool has insufficient liquidity for this trade size`);
    console.log(`   3. Quoter address is incorrect for this DEX`);
    console.log(`   4. Token pair doesn't exist in this pool`);
    throw new Error(`Quote failed for swap 2: ${e.message || e}`);
  }
  
  timings.quote = Date.now() - quoteStart;
  console.log(`[TIMING] Quote: ${formatDuration(timings.quote)}`);

  // Validate pool token order matches swap direction
  // This is critical: if pool has tokens in reverse order, the swap will fail
  console.log('\n🔍 Validating pool token order...');
  const pool1Token0 = poolInfo1.token0.toLowerCase();
  const pool1Token1 = poolInfo1.token1.toLowerCase();
  const tokenInLower = tokenIn.toLowerCase();
  const tokenMidLower = tokenMid.toLowerCase();
  
  const pool1Matches = (pool1Token0 === tokenInLower && pool1Token1 === tokenMidLower) ||
                       (pool1Token0 === tokenMidLower && pool1Token1 === tokenInLower);
  
  if (!pool1Matches) {
    console.log(`⚠️  WARNING: Pool 1 token order mismatch!`);
    console.log(`   Pool tokens: ${pool1Token0.slice(0, 10)}... / ${pool1Token1.slice(0, 10)}...`);
    console.log(`   Swap direction: ${tokenInLower.slice(0, 10)}... → ${tokenMidLower.slice(0, 10)}...`);
    console.log(`   This may cause swap 1 to fail.`);
  } else {
    console.log(`   ✅ Pool 1 token order matches swap direction`);
  }
  
  const pool2Token0 = poolInfo2.token0.toLowerCase();
  const pool2Token1 = poolInfo2.token1.toLowerCase();
  const tokenOutLower = actualTokenOut.toLowerCase();
  
  const pool2Matches = (pool2Token0 === tokenMidLower && pool2Token1 === tokenOutLower) ||
                       (pool2Token0 === tokenOutLower && pool2Token1 === tokenMidLower);
  
  if (!pool2Matches) {
    console.log(`⚠️  WARNING: Pool 2 token order mismatch!`);
    console.log(`   Pool tokens: ${pool2Token0.slice(0, 10)}... / ${pool2Token1.slice(0, 10)}...`);
    console.log(`   Swap direction: ${tokenMidLower.slice(0, 10)}... → ${tokenOutLower.slice(0, 10)}...`);
    console.log(`   This may cause swap 2 to fail.`);
  } else {
    console.log(`   ✅ Pool 2 token order matches swap direction`);
  }

  // Encode swaps
  const encodeStart = Date.now();
  // Swap 1: tokenIn → tokenMid (recipient = ARB_CONTRACT)
  const swapData1 = encodeSwap(poolInfo1, tokenIn, tokenMid, amountIn, ARB_CONTRACT);
  console.log(`\nSwap 1 calldata: ${swapData1.slice(0, 66)}...`);
  const selector1 = swapData1.slice(0, 10);
  console.log(`   Function selector: ${selector1}`);
  console.log(`   Router type: ${poolInfo1.routerType}`);
  console.log(`   Router: ${poolInfo1.router}`);
  console.log(`   Fee: ${poolInfo1.fee ?? 'N/A'}`);
  
  // Validate selector for Router01 (HyperSwap V3)
  if (poolInfo1.routerType === 'v3_flat') {
    const expectedSelector = '0x414bf389'; // Router01 exactInputSingle
    if (selector1.toLowerCase() !== expectedSelector.toLowerCase()) {
      console.log(`   ⚠️  WARNING: Unexpected selector! Expected ${expectedSelector} for Router01`);
      console.log(`   This may indicate an encoding issue.`);
    } else {
      console.log(`   ✅ Selector matches Router01 (${expectedSelector})`);
    }
  }

  // Swap 2: tokenMid → tokenOut (recipient = ARB_CONTRACT)
  const swapData2 = encodeSwap(poolInfo2, tokenMid, actualTokenOut, swap2Amount, ARB_CONTRACT);
  console.log(`Swap 2 calldata: ${swapData2.slice(0, 66)}...`);
  const selector2 = swapData2.slice(0, 10);
  console.log(`   Function selector: ${selector2}`);
  console.log(`   Router type: ${poolInfo2.routerType}`);
  console.log(`   Router: ${poolInfo2.router}`);
  console.log(`   Fee: ${poolInfo2.fee ?? 'N/A'}`);
  
  // Validate selector - both Router01 (v3_flat) and some SwapRouter implementations use 0x414bf389
  // UltraSolid V3 uses Router01 style even though classified as v3_tuple
  if (poolInfo2.routerType === 'v3_flat' || poolInfo2.router.toLowerCase() === '0xa09c58f1edddeb568a1ed034a6901ff2564cf6e6') {
    const expectedSelector = '0x414bf389'; // Router01 exactInputSingle
    if (selector2.toLowerCase() !== expectedSelector.toLowerCase()) {
      console.log(`   ⚠️  WARNING: Unexpected selector! Expected ${expectedSelector} for Router01`);
    } else {
      console.log(`   ✅ Selector matches Router01 (${expectedSelector})`);
    }
  } else if (poolInfo2.routerType === 'v3_tuple') {
    // Some SwapRouter implementations use 0x414bf389 (Router01 style)
    // Others use 0x04e45aaf (standard SwapRouter tuple)
    const expectedSelectors = ['0x414bf389', '0x04e45aaf'];
    if (!expectedSelectors.includes(selector2.toLowerCase())) {
      console.log(`   ⚠️  WARNING: Unexpected selector! Expected one of ${expectedSelectors.join(' or ')}`);
    } else {
      console.log(`   ✅ Selector valid (${selector2})`);
    }
  }
  timings.encodeSwaps = Date.now() - encodeStart;
  console.log(`[TIMING] Encode swaps: ${formatDuration(timings.encodeSwaps)}`);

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
      console.log(`  router1: ${poolInfo1.router}`);
      console.log(`  router2: ${poolInfo2.router}`);
      
      txHash = await walletClient.writeContract({
        address: ARB_CONTRACT,
        abi: ARB_ABI,
        functionName: 'executeArbitrage',
        args: [
          actualTokenOut,  // profitToken
          minProfit,       // minProfit
          allowLoss,       // allowLoss (NEW)
          deadline,        // deadline (NEW)
          poolInfo1.router, // router1
          swapData1,       // swapData1
          poolInfo2.router, // router2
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
      console.log(`  router1: ${poolInfo1.router}`);
      console.log(`  router2: ${poolInfo2.router}`);
      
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
          poolInfo1.router, // router1
          swapData1,       // swapData1
          poolInfo2.router, // router2
          swapData2,       // swapData2
        ],
        account,
        chain,
      });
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
    console.log(`Swap 1 quote: ~${formatUnits(expectedMidAmount, decimalsMid)} ${symbolMid}`);
    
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

