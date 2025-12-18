#!/usr/bin/env tsx

import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, "../../../.env") });

import { createPublicClient, http, defineChain, formatUnits, parseUnits } from "viem";
import { getProfileByKey, classifyPool, fetchPairLatest, getPairPriceUsd } from "@amm-arb-bot/core";
import type { PublicClient } from "viem";

const UNIV2_PAIR_ABI = [
  {
    constant: true,
    inputs: [],
    name: "getReserves",
    outputs: [
      { name: "reserve0", type: "uint112" },
      { name: "reserve1", type: "uint112" },
      { name: "blockTimestampLast", type: "uint32" }
    ],
    type: "function"
  },
  {
    constant: true,
    inputs: [],
    name: "token0",
    outputs: [{ name: "", type: "address" }],
    type: "function"
  },
  {
    constant: true,
    inputs: [],
    name: "token1",
    outputs: [{ name: "", type: "address" }],
    type: "function"
  }
] as const;

const UNIV3_POOL_ABI = [
  {
    inputs: [],
    name: "slot0",
    outputs: [
      { name: "sqrtPriceX96", type: "uint160" },
      { name: "tick", type: "int24" },
      { name: "observationIndex", type: "uint16" },
      { name: "observationCardinality", type: "uint16" },
      { name: "observationCardinalityNext", type: "uint16" },
      { name: "feeProtocol", type: "uint8" },
      { name: "unlocked", type: "bool" }
    ],
    stateMutability: "view",
    type: "function"
  },
  {
    inputs: [],
    name: "token0",
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
    type: "function"
  },
  {
    inputs: [],
    name: "token1",
    outputs: [{ name: "", type: "address" }],
    stateMutability: "view",
    type: "function"
  },
  {
    inputs: [],
    name: "fee",
    outputs: [{ name: "", type: "uint24" }],
    stateMutability: "view",
    type: "function"
  },
  {
    inputs: [],
    name: "liquidity",
    outputs: [{ name: "", type: "uint128" }],
    stateMutability: "view",
    type: "function"
  }
] as const;

const ERC20_ABI = [
  {
    constant: true,
    inputs: [],
    name: "decimals",
    outputs: [{ name: "", type: "uint8" }],
    type: "function"
  },
  {
    constant: true,
    inputs: [],
    name: "symbol",
    outputs: [{ name: "", type: "string" }],
    type: "function"
  }
] as const;

const QUOTER_V2_ABI = [
  {
    inputs: [
      {
        components: [
          { name: "tokenIn", type: "address" },
          { name: "tokenOut", type: "address" },
          { name: "amountIn", type: "uint256" },
          { name: "fee", type: "uint24" },
          { name: "sqrtPriceLimitX96", type: "uint160" }
        ],
        name: "params",
        type: "tuple"
      }
    ],
    name: "quoteExactInputSingle",
    outputs: [
      { name: "amountOut", type: "uint256" },
      { name: "sqrtPriceX96After", type: "uint160" },
      { name: "initializedTicksCrossed", type: "uint32" },
      { name: "gasEstimate", type: "uint256" }
    ],
    stateMutability: "nonpayable",
    type: "function"
  }
] as const;

const ROUTER_V2_ABI = [
  {
    constant: true,
    inputs: [
      { name: "amountIn", type: "uint256" },
      { name: "reserveIn", type: "uint256" },
      { name: "reserveOut", type: "uint256" }
    ],
    name: "getAmountOut",
    outputs: [{ name: "amountOut", type: "uint256" }],
    stateMutability: "pure",
    type: "function"
  }
] as const;

interface TestConfig {
  pool: `0x${string}`;
  name: string;
  amountInHuman: string; // e.g. "1" or "0.1"
}

function setupClient(rpc: string): PublicClient {
  const chain = defineChain({
    id: 999,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } }
  });
  return createPublicClient({ chain, transport: http(rpc) }) as PublicClient;
}

/**
 * Local V2 quote: constant product formula
 * amountOut = (amountIn * 997 * reserveOut) / (reserveIn * 1000 + amountIn * 997)
 */
function computeV2LocalQuote(
  amountIn: bigint,
  reserveIn: bigint,
  reserveOut: bigint
): bigint {
  if (amountIn === 0n || reserveIn === 0n || reserveOut === 0n) return 0n;
  const amountInWithFee = amountIn * 997n;
  const numerator = amountInWithFee * reserveOut;
  const denominator = reserveIn * 1000n + amountInWithFee;
  return numerator / denominator;
}

/**
 * Local V3 quote: sqrtPriceX96 conversion with fee adjustment
 * 
 * From Uniswap V3 whitepaper and StackOverflow:
 * - sqrtPriceX96 = sqrt(token1/token0) * 2^96
 *   where token1/token0 is the price in RAW token units (including decimals)
 * - To get price: price = (sqrtPriceX96 / 2^96)^2 = (sqrtPriceX96)^2 / 2^192
 * 
 * Example: If 1 token0 = 1000 token1 (human-readable)
 *   and token0 has 18 decimals, token1 has 6 decimals:
 *   price_raw = (1000 * 10^6) / (1 * 10^18) = 0.000001
 *   sqrtPriceX96 = sqrt(0.000001) * 2^96 = 0.001 * 2^96
 * 
 * Reference: https://stackoverflow.com/questions/78182497/how-to-calculate-sqrtpricex96-for-uniswap-pool-creation
 * 
 * Note: This is zero-slippage approximation. For small trades, very accurate.
 *       For larger trades, deviation increases due to tick crossings.
 */
function computeV3LocalQuote(
  amountIn: bigint,
  sqrtPriceX96: bigint,
  token0: `0x${string}`,
  tokenIn: `0x${string}`,
  decimalsIn: number,
  decimalsOut: number,
  feeTier: number = 0 // fee in basis points (e.g., 500 = 0.05%)
): bigint {
  if (amountIn === 0n || sqrtPriceX96 === 0n) return 0n;
  
  // Apply fee to input amount (fee is taken from input)
  // amountInAfterFee = amountIn * (1 - fee/1000000)
  const feeMultiplier = 1000000 - feeTier; // e.g., 500 fee -> 999500
  const amountInAfterFee = (amountIn * BigInt(feeMultiplier)) / 1000000n;
  
  // price = (sqrtPriceX96)^2 / 2^192
  // This is already in raw token units (accounts for decimals)
  const Q192 = 2n ** 192n;
  
  const sqrtPriceSquared = sqrtPriceX96 * sqrtPriceX96;
  
  if (tokenIn.toLowerCase() === token0.toLowerCase()) {
    // Selling token0 for token1
    // amountOut_token1 = amountInAfterFee_token0 * price
    // amountOut = (amountInAfterFee * sqrtPriceX96^2) / 2^192
    
    // To avoid overflow with large numbers, use floating point
    const amountInFloat = Number(amountInAfterFee);
    const priceFloat = Number(sqrtPriceSquared) / Number(Q192);
    const amountOutFloat = amountInFloat * priceFloat;
    
    return BigInt(Math.floor(amountOutFloat));
  } else {
    // Selling token1 for token0
    // amountOut_token0 = amountInAfterFee_token1 / price
    // amountOut = (amountInAfterFee * 2^192) / sqrtPriceX96^2
    
    const amountInFloat = Number(amountInAfterFee);
    const priceFloat = Number(sqrtPriceSquared) / Number(Q192);
    const amountOutFloat = amountInFloat / priceFloat;
    
    return BigInt(Math.floor(amountOutFloat));
  }
}

async function testV2Pool(
  client: PublicClient,
  config: TestConfig,
  rpc: string
): Promise<void> {
  console.log(`\n${"=".repeat(80)}`);
  console.log(`Testing V2 Pool: ${config.name}`);
  console.log(`Pool: ${config.pool}`);
  console.log(`${"=".repeat(80)}\n`);

  // 1. Classify pool
  console.log(`[1] Classifying pool...`);
  const traits = await classifyPool(config.pool, { rpc, preferCache: false });
  console.log(`    Family: ${traits.family}`);
  
  if (traits.family !== "univ2") {
    console.error(`    ERROR: Expected univ2, got ${traits.family}`);
    return;
  }

  // 2. Read pool state
  console.log(`\n[2] Reading pool state...`);
  const [token0, token1, reserves] = await Promise.all([
    client.readContract({
      address: config.pool,
      abi: UNIV2_PAIR_ABI,
      functionName: "token0"
    }) as Promise<`0x${string}`>,
    client.readContract({
      address: config.pool,
      abi: UNIV2_PAIR_ABI,
      functionName: "token1"
    }) as Promise<`0x${string}`>,
    client.readContract({
      address: config.pool,
      abi: UNIV2_PAIR_ABI,
      functionName: "getReserves"
    }) as Promise<[bigint, bigint, number]>
  ]);

  const [reserve0, reserve1] = reserves;
  
  const [decimals0, decimals1, symbol0, symbol1] = await Promise.all([
    client.readContract({ address: token0, abi: ERC20_ABI, functionName: "decimals" }) as Promise<number>,
    client.readContract({ address: token1, abi: ERC20_ABI, functionName: "decimals" }) as Promise<number>,
    client.readContract({ address: token0, abi: ERC20_ABI, functionName: "symbol" }) as Promise<string>,
    client.readContract({ address: token1, abi: ERC20_ABI, functionName: "symbol" }) as Promise<string>
  ]);

  console.log(`    Token0: ${symbol0} (${token0})`);
  console.log(`    Token1: ${symbol1} (${token1})`);
  console.log(`    Reserve0: ${formatUnits(reserve0, decimals0)} ${symbol0}`);
  console.log(`    Reserve1: ${formatUnits(reserve1, decimals1)} ${symbol1}`);

  // 2.5. Fetch DexScreener price
  console.log(`\n[2.5] Fetching DexScreener price...`);
  const dexScreenerData = await fetchDexScreenerPrice(config.pool, token0, token1);
  let dexBaseSymbol = symbol0;
  let dexQuoteSymbol = symbol1;
  if (dexScreenerData) {
    dexBaseSymbol = dexScreenerData.baseSymbol;
    dexQuoteSymbol = dexScreenerData.quoteSymbol;
    console.log(`    DexScreener base token: ${dexBaseSymbol}`);
    console.log(`    DexScreener quote token: ${dexQuoteSymbol}`);
    console.log(`    DexScreener base price (USD): $${dexScreenerData.priceUsd.toFixed(6)}`);
    console.log(`    DexScreener native price: ${dexScreenerData.priceNative.toFixed(6)} ${dexQuoteSymbol} per 1 ${dexBaseSymbol}`);
  } else {
    console.log(`    ⚠️  Could not fetch DexScreener price`);
  }

  // 3. Test both directions
  for (const direction of ["token0->token1", "token1->token0"]) {
    const isToken0In = direction === "token0->token1";
    const tokenIn = isToken0In ? token0 : token1;
    const tokenOut = isToken0In ? token1 : token0;
    const decimalsIn = isToken0In ? decimals0 : decimals1;
    const decimalsOut = isToken0In ? decimals1 : decimals0;
    const symbolIn = isToken0In ? symbol0 : symbol1;
    const symbolOut = isToken0In ? symbol1 : symbol0;
    const reserveIn = isToken0In ? reserve0 : reserve1;
    const reserveOut = isToken0In ? reserve1 : reserve0;
    
    const amountIn = parseUnits(config.amountInHuman, decimalsIn);
    
    console.log(`\n[3] Testing ${direction}: ${config.amountInHuman} ${symbolIn} -> ${symbolOut}`);
    
    // Local quote
    const localStart = Date.now();
    const localQuote = computeV2LocalQuote(amountIn, reserveIn, reserveOut);
    const localTime = Date.now() - localStart;
    
    console.log(`    Local quote: ${formatUnits(localQuote, decimalsOut)} ${symbolOut} (${localTime}ms)`);
    console.log(`    ℹ️  V2 router doesn't expose getAmountOut - local formula is canonical`);
    console.log(`    ✅ Local quote uses standard UniV2 formula (997/1000 fee)`);
    
    // DexScreener quote (if available)
    if (dexScreenerData) {
      // Determine if we're swapping base -> quote or quote -> base
      const symbolInUpper = symbolIn.toUpperCase();
      const isBaseTokenIn = symbolInUpper === dexBaseSymbol.toUpperCase();
      
      const dexScreenerQuote = dexScreenerPriceToQuote(
        amountIn,
        decimalsIn,
        decimalsOut,
        dexScreenerData.priceNative,
        isBaseTokenIn
      );
      console.log(`    DexScreener quote: ${formatUnits(dexScreenerQuote, decimalsOut)} ${symbolOut}`);
      
      // Compare local vs DexScreener
      const diff = dexScreenerQuote > localQuote ? dexScreenerQuote - localQuote : localQuote - dexScreenerQuote;
      const diffPercent = Number(diff * 10000n / (dexScreenerQuote || 1n)) / 100;
      const status = diffPercent < 0.01 ? '✅' : diffPercent < 0.1 ? '✅' : diffPercent < 0.5 ? '⚠️' : diffPercent < 1 ? '⚠️' : '❌';
      console.log(`    Difference (local vs DexScreener): ${formatUnits(diff, decimalsOut)} ${symbolOut} (${diffPercent.toFixed(4)}%) ${status}`);
      console.log(`    ℹ️  Note: V2 doesn't have quoter - local formula is reference`);
    }
  }
}

async function fetchDexScreenerPrice(
  poolAddress: string,
  token0Address: string,
  token1Address: string
): Promise<{ priceUsd: number; priceNative: number; baseSymbol: string; quoteSymbol: string } | null> {
  try {
    // DexScreener's /latest/dex/pairs/ endpoint doesn't work reliably
    // Instead, fetch pairs for both tokens and find the matching pair
    const addrLower = poolAddress.toLowerCase();
    
    // Try token0 first
    const url0 = `https://api.dexscreener.com/token-pairs/v1/hyperevm/${token0Address}`;
    const res0 = await fetch(url0);
    if (res0.ok) {
      const data0 = await res0.json() as unknown;
      const pairs0 = Array.isArray(data0) ? data0 : ((data0 as any)?.pairs ?? []);
      const matchingPair = pairs0.find((p: any) => p.pairAddress?.toLowerCase() === addrLower);
      
      if (matchingPair) {
        const basePriceUsd = matchingPair.priceUsd ? parseFloat(matchingPair.priceUsd) : null;
        const priceNative = matchingPair.priceNative ? parseFloat(matchingPair.priceNative) : 0;
        
        if (basePriceUsd !== null) {
          return {
            priceUsd: basePriceUsd,
            priceNative,
            baseSymbol: matchingPair.baseToken?.symbol ?? 'UNKNOWN',
            quoteSymbol: matchingPair.quoteToken?.symbol ?? 'UNKNOWN',
          };
        }
      }
    }
    
    // Try token1 if token0 didn't work
    const url1 = `https://api.dexscreener.com/token-pairs/v1/hyperevm/${token1Address}`;
    const res1 = await fetch(url1);
    if (res1.ok) {
      const data1 = await res1.json() as unknown;
      const pairs1 = Array.isArray(data1) ? data1 : ((data1 as any)?.pairs ?? []);
      const matchingPair = pairs1.find((p: any) => p.pairAddress?.toLowerCase() === addrLower);
      
      if (matchingPair) {
        const basePriceUsd = matchingPair.priceUsd ? parseFloat(matchingPair.priceUsd) : null;
        const priceNative = matchingPair.priceNative ? parseFloat(matchingPair.priceNative) : 0;
        
        if (basePriceUsd !== null) {
          return {
            priceUsd: basePriceUsd,
            priceNative,
            baseSymbol: matchingPair.baseToken?.symbol ?? 'UNKNOWN',
            quoteSymbol: matchingPair.quoteToken?.symbol ?? 'UNKNOWN',
          };
        }
      }
    }
    
    return null;
  } catch (e) {
    return null;
  }
}

/**
 * Convert DexScreener price to expected output amount for a swap
 * priceNative is in terms of quoteToken (how many quoteToken per 1 baseToken)
 */
function dexScreenerPriceToQuote(
  amountIn: bigint,
  decimalsIn: number,
  decimalsOut: number,
  priceNative: number,
  isBaseTokenIn: boolean
): bigint {
  const amountInHuman = Number(formatUnits(amountIn, decimalsIn));
  
  if (isBaseTokenIn) {
    // Selling base token for quote token
    // amountOut = amountIn * priceNative
    const amountOutHuman = amountInHuman * priceNative;
    return parseUnits(amountOutHuman.toFixed(decimalsOut), decimalsOut);
  } else {
    // Selling quote token for base token
    // amountOut = amountIn / priceNative
    if (priceNative === 0) return 0n;
    const amountOutHuman = amountInHuman / priceNative;
    return parseUnits(amountOutHuman.toFixed(decimalsOut), decimalsOut);
  }
}

async function testV3Pool(
  client: PublicClient,
  config: TestConfig,
  rpc: string
): Promise<void> {
  console.log(`\n${"=".repeat(80)}`);
  console.log(`Testing V3 Pool: ${config.name}`);
  console.log(`Pool: ${config.pool}`);
  console.log(`${"=".repeat(80)}\n`);

  // 1. Classify pool
  console.log(`[1] Classifying pool...`);
  const traits = await classifyPool(config.pool, { rpc, preferCache: false });
  console.log(`    Family: ${traits.family}`);
  console.log(`    Fee: ${traits.fee}`);
  
  if (traits.family !== "univ3") {
    console.error(`    ERROR: Expected univ3, got ${traits.family}`);
    return;
  }

  // 2. Read pool state
  console.log(`\n[2] Reading pool state...`);
  const [token0, token1, slot0Data, liquidity, fee] = await Promise.all([
    client.readContract({
      address: config.pool,
      abi: UNIV3_POOL_ABI,
      functionName: "token0"
    }) as Promise<`0x${string}`>,
    client.readContract({
      address: config.pool,
      abi: UNIV3_POOL_ABI,
      functionName: "token1"
    }) as Promise<`0x${string}`>,
    client.readContract({
      address: config.pool,
      abi: UNIV3_POOL_ABI,
      functionName: "slot0"
    }) as Promise<[bigint, number, number, number, number, number, boolean]>,
    client.readContract({
      address: config.pool,
      abi: UNIV3_POOL_ABI,
      functionName: "liquidity"
    }) as Promise<bigint>,
    client.readContract({
      address: config.pool,
      abi: UNIV3_POOL_ABI,
      functionName: "fee"
    }) as Promise<number>
  ]);

  const [sqrtPriceX96, tick] = slot0Data;
  
  const [decimals0, decimals1, symbol0, symbol1] = await Promise.all([
    client.readContract({ address: token0, abi: ERC20_ABI, functionName: "decimals" }) as Promise<number>,
    client.readContract({ address: token1, abi: ERC20_ABI, functionName: "decimals" }) as Promise<number>,
    client.readContract({ address: token0, abi: ERC20_ABI, functionName: "symbol" }) as Promise<string>,
    client.readContract({ address: token1, abi: ERC20_ABI, functionName: "symbol" }) as Promise<string>
  ]);

  console.log(`    Token0: ${symbol0} (${token0}) [${decimals0} decimals]`);
  console.log(`    Token1: ${symbol1} (${token1}) [${decimals1} decimals]`);
  console.log(`    sqrtPriceX96: ${sqrtPriceX96.toString()}`);
  console.log(`    Tick: ${tick}`);
  console.log(`    Liquidity: ${liquidity.toString()}`);
  console.log(`    Fee: ${fee} (${fee / 10000}%)`);

  // Calculate human-readable price from sqrtPriceX96
  // price = (sqrtPriceX96 / 2^96)^2 * (10^decimals0 / 10^decimals1)
  // This gives price in terms of "how many token1 per 1 token0"
  const Q96 = 2n ** 96n;
  const sqrtPriceFloat = Number(sqrtPriceX96) / Number(Q96);
  const priceRaw = sqrtPriceFloat * sqrtPriceFloat;
  const decimalAdjustment = 10 ** (decimals1 - decimals0);
  const priceToken1PerToken0 = priceRaw * decimalAdjustment;
  
  console.log(`    Derived price: 1 ${symbol0} = ${priceToken1PerToken0.toFixed(6)} ${symbol1}`);
  console.log(`    Derived price: 1 ${symbol1} = ${(1 / priceToken1PerToken0).toFixed(6)} ${symbol0}`);

  // 2.5. Fetch DexScreener price
  console.log(`\n[2.5] Fetching DexScreener price...`);
  const dexScreenerData = await fetchDexScreenerPrice(config.pool, token0, token1);
  let dexBaseSymbol = symbol0;
  let dexQuoteSymbol = symbol1;
  if (dexScreenerData) {
    dexBaseSymbol = dexScreenerData.baseSymbol;
    dexQuoteSymbol = dexScreenerData.quoteSymbol;
    console.log(`    DexScreener base token: ${dexBaseSymbol}`);
    console.log(`    DexScreener quote token: ${dexQuoteSymbol}`);
    console.log(`    DexScreener base price (USD): $${dexScreenerData.priceUsd.toFixed(6)}`);
    console.log(`    DexScreener native price: ${dexScreenerData.priceNative.toFixed(6)} ${dexQuoteSymbol} per 1 ${dexBaseSymbol}`);
  } else {
    console.log(`    ⚠️  Could not fetch DexScreener price`);
  }

  // 3. Test both directions with quoter
  const profile = getProfileByKey("hyperswap_v3");
  if (!profile.quoterV2) {
    console.error(`    ERROR: No quoterV2 found in profile`);
    return;
  }

  for (const direction of ["token0->token1", "token1->token0"]) {
    const isToken0In = direction === "token0->token1";
    const tokenIn = isToken0In ? token0 : token1;
    const tokenOut = isToken0In ? token1 : token0;
    const decimalsIn = isToken0In ? decimals0 : decimals1;
    const decimalsOut = isToken0In ? decimals1 : decimals0;
    const symbolIn = isToken0In ? symbol0 : symbol1;
    const symbolOut = isToken0In ? symbol1 : symbol0;
    
    const amountIn = parseUnits(config.amountInHuman, decimalsIn);
    
    console.log(`\n[3] Testing ${direction}: ${config.amountInHuman} ${symbolIn} -> ${symbolOut}`);
    
    // Local quote WITHOUT fee
    const localStartNoFee = Date.now();
    const localQuoteNoFee = computeV3LocalQuote(
      amountIn,
      sqrtPriceX96,
      token0,
      tokenIn,
      decimalsIn,
      decimalsOut,
      0 // no fee
    );
    const localTimeNoFee = Date.now() - localStartNoFee;
    
    console.log(`    Local quote (zero-slippage, no fee): ${formatUnits(localQuoteNoFee, decimalsOut)} ${symbolOut} (${localTimeNoFee}ms)`);
    
    // Local quote WITH fee
    const localStart = Date.now();
    const localQuote = computeV3LocalQuote(
      amountIn,
      sqrtPriceX96,
      token0,
      tokenIn,
      decimalsIn,
      decimalsOut,
      fee
    );
    const localTime = Date.now() - localStart;
    
    console.log(`    Local quote (zero-slippage, with ${fee/10000}% fee): ${formatUnits(localQuote, decimalsOut)} ${symbolOut} (${localTime}ms)`);
    
    // DexScreener quote (if available)
    let dexScreenerQuote: bigint | null = null;
    if (dexScreenerData) {
      // Determine if we're swapping base -> quote or quote -> base
      // DexScreener: baseToken is the "base", quoteToken is the "quote"
      const symbolInUpper = symbolIn.toUpperCase();
      const symbolOutUpper = symbolOut.toUpperCase();
      const isBaseTokenIn = symbolInUpper === dexBaseSymbol.toUpperCase();
      
      if (isBaseTokenIn) {
        // Swapping base -> quote: amountOut = amountIn * priceNative
        dexScreenerQuote = dexScreenerPriceToQuote(
          amountIn,
          decimalsIn,
          decimalsOut,
          dexScreenerData.priceNative,
          true
        );
      } else {
        // Swapping quote -> base: amountOut = amountIn / priceNative
        dexScreenerQuote = dexScreenerPriceToQuote(
          amountIn,
          decimalsIn,
          decimalsOut,
          dexScreenerData.priceNative,
          false
        );
      }
      console.log(`    DexScreener quote: ${formatUnits(dexScreenerQuote, decimalsOut)} ${symbolOut}`);
    }
    
    // Quoter quote (with slippage)
    let quoterQuote: bigint | null = null;
    let ticksCrossed = 0;
    try {
      const quoterStart = Date.now();
      const quoterResult = await client.simulateContract({
        address: profile.quoterV2 as `0x${string}`,
        abi: QUOTER_V2_ABI,
        functionName: "quoteExactInputSingle",
        args: [{
          tokenIn,
          tokenOut,
          amountIn,
          fee,
          sqrtPriceLimitX96: 0n
        }]
      });
      const quoterTime = Date.now() - quoterStart;
      
      const [amountOut, sqrtPriceX96After, ticksCrossedResult, gasEstimate] = quoterResult.result as [bigint, bigint, number, bigint];
      quoterQuote = amountOut;
      ticksCrossed = ticksCrossedResult;
      
      console.log(`    Quoter quote (with slippage & fee): ${formatUnits(amountOut, decimalsOut)} ${symbolOut} (${quoterTime}ms)`);
      console.log(`    Ticks crossed: ${ticksCrossed}, Gas estimate: ${gasEstimate.toString()}`);
      
      // Price impact from tick crossings
      if (ticksCrossed > 0) {
        const impactPercent = Number((localQuoteNoFee - amountOut) * 10000n / localQuoteNoFee) / 100;
        console.log(`    Price impact: ${impactPercent.toFixed(4)}% (${ticksCrossed} tick${ticksCrossed > 1 ? 's' : ''} crossed)`);
      } else {
        console.log(`    Price impact: Negligible (no ticks crossed)`);
      }
      
    } catch (e: any) {
      console.error(`    ERROR querying quoter: ${e.message}`);
    }
    
    // Comparison table
    console.log(`\n    ┌─ COMPARISON ──────────────────────────────────────────`);
    
    if (quoterQuote) {
      // Compare local vs quoter
      const diffLocalQuoter = quoterQuote > localQuote ? quoterQuote - localQuote : localQuote - quoterQuote;
      const diffPercentLocalQuoter = Number(diffLocalQuoter * 10000n / quoterQuote) / 100;
      const localQuoterStatus = diffPercentLocalQuoter < 0.01 ? '✅' : diffPercentLocalQuoter < 0.1 ? '✅' : diffPercentLocalQuoter < 0.5 ? '⚠️' : diffPercentLocalQuoter < 1 ? '⚠️' : '❌';
      console.log(`    │ Local vs Quoter: ${diffPercentLocalQuoter.toFixed(4)}% ${localQuoterStatus}`);
      
      // Compare DexScreener vs quoter (if available)
      if (dexScreenerQuote) {
        const diffDexQuoter = quoterQuote > dexScreenerQuote ? quoterQuote - dexScreenerQuote : dexScreenerQuote - quoterQuote;
        const diffPercentDexQuoter = Number(diffDexQuoter * 10000n / quoterQuote) / 100;
        const dexQuoterStatus = diffPercentDexQuoter < 0.01 ? '✅' : diffPercentDexQuoter < 0.1 ? '✅' : diffPercentDexQuoter < 0.5 ? '⚠️' : diffPercentDexQuoter < 1 ? '⚠️' : '❌';
        console.log(`    │ DexScreener vs Quoter: ${diffPercentDexQuoter.toFixed(4)}% ${dexQuoterStatus}`);
        
        // Compare local vs DexScreener
        const diffLocalDex = dexScreenerQuote > localQuote ? dexScreenerQuote - localQuote : localQuote - dexScreenerQuote;
        const diffPercentLocalDex = Number(diffLocalDex * 10000n / (dexScreenerQuote || 1n)) / 100;
        const localDexStatus = diffPercentLocalDex < 0.01 ? '✅' : diffPercentLocalDex < 0.1 ? '✅' : diffPercentLocalDex < 0.5 ? '⚠️' : diffPercentLocalDex < 1 ? '⚠️' : '❌';
        console.log(`    │ Local vs DexScreener: ${diffPercentLocalDex.toFixed(4)}% ${localDexStatus}`);
      }
      
      console.log(`    └───────────────────────────────────────────────────────`);
      console.log(`    Reference: Quoter is considered ground truth (accounts for slippage)`);
    }
  }
}

(async () => {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) {
    console.error("Missing RPC or HYPEREVM_RPC_URL env var");
    process.exit(1);
  }

  const client = setupClient(rpc);

  const testConfigs: TestConfig[] = [
    {
      name: "HyperSwap V3 WHYPE/USDT0",
      pool: "0x337b56d87a6185cd46af3ac2cdf03cbc37070c30",
      amountInHuman: "1"
    },
    {
      name: "prjx V3 kHYPE/WHYPE",
      pool: "0xbe352daF66af94ccF2012a154a67DAEF95FAcB91",
      amountInHuman: "1"
    }
  ];

  for (const config of testConfigs) {
    try {
      const traits = await classifyPool(config.pool, { rpc, preferCache: false });
      if (traits.family === "univ2") {
        await testV2Pool(client, config, rpc);
      } else if (traits.family === "univ3") {
        await testV3Pool(client, config, rpc);
      } else {
        console.error(`Unknown family: ${traits.family}`);
      }
    } catch (e: any) {
      console.error(`\nFailed to test ${config.name}:`, e.message);
    }
  }

  console.log(`\n${"=".repeat(80)}`);
  console.log("Test complete");
  console.log(`${"=".repeat(80)}\n`);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

