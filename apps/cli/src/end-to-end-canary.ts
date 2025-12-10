#!/usr/bin/env tsx

import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, "../../../.env") });

import {
  acquireBaseFast,
  sellBaseToStableFast,
  type EnvDeps,
  type IMarketData,
  type IBalanceSvc,
  type IOrderSvc
} from "@arb/hypercore";
import type { ITokenRegistry } from "@arb/hypercore";
import { CORE_STABLES } from "@arb/hypercore";
import { endpoints, CoreHttp, TokenRegistry, BalanceSvc, MarketData, OrderSvc, ERC20_ABI } from "@arb/hypercore";
import { createCoreBridgeAdapter } from "@amm-arb-bot/core";
import { createPublicClient, createWalletClient, http, parseUnits, defineChain, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getProfileByKey, makeEvmAdapter, classifyPool, getLockedProfile, setLockedProfile, getPoolFactory, ROUTER_PROFILES } from "@amm-arb-bot/core";
import type { SwapPlan } from "@amm-arb-bot/core";
import process from "node:process";

function parseArgs() {
  const a: Record<string, string> = Object.fromEntries(
    process.argv
      .slice(2)
      .map((s) => {
        const [k, v] = s.replace(/^--/, "").split("=");
        return [k, v ?? "true"];
      })
  );
  return a;
}

function getEnv(key: string): string | undefined {
  return process.env[key];
}

function requireEnv(key: string): string {
  const val = getEnv(key);
  if (!val) throw new Error(`Missing required env var: ${key}`);
  return val;
}

// Loaders
async function loadRegistry(): Promise<TokenRegistry & ITokenRegistry> {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const exchangeUrl = `${rest}/exchange`;
  const httpc = new CoreHttp(infoUrl, exchangeUrl);
  const registry = new TokenRegistry(httpc);
  await registry.load();
  return registry as TokenRegistry & ITokenRegistry;
}

function loadMarket(registry: TokenRegistry): IMarketData {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const httpc = new CoreHttp(infoUrl, "");
  const market = new MarketData(httpc);

  return {
    async bestBidAsk(pair: { base: string; quote: string }) {
      const pairMeta = registry.requirePairBySymbols(pair.base, pair.quote);
      const bba = await market.bestBidAsk({
        baseId: pairMeta.baseId,
        quoteId: pairMeta.quoteId,
        pairIndex: pairMeta.pairIndex
      });
      return { bidPx: bba.bidPx, askPx: bba.askPx, midPx: bba.midPx };
    }
  };
}

function loadBalanceSvc(registry: TokenRegistry): IBalanceSvc {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const httpc = new CoreHttp(infoUrl, "");
  const balanceSvc = new BalanceSvc(httpc, registry);

  return {
    async fetchAll(user: string) {
      const balances = await balanceSvc.fetchAll(user);
      const map = new Map<string, { free: bigint; decimals: number }>();
      for (const bal of balances) {
        map.set(bal.symbol, { free: bal.free, decimals: bal.decimals });
      }
      return map;
    }
  };
}

function loadOrderSvc(): IOrderSvc {
  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE_KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;
  const orderSvc = new OrderSvc(pk);

  return {
    async placeLimitIOC(params: {
      assetId: number;
      isBuy: boolean;
      limitPx: number;
      sz: number;
      szDecimals: number;
      tif: "IOC" | "GTC";
    }) {
      return orderSvc.placeLimitIOC(params);
    },
    async waitFill(orderId: string, timeoutMs?: number) {
      return orderSvc.waitFill(orderId, timeoutMs ?? 5000);
    }
  };
}

function getUserAddress(): string {
  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE_KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;
  const account = privateKeyToAccount(pk);
  return account.address;
}

function getPrivateKey(): `0x${string}` {
  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE_KEY env");
  return (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;
}

async function setupEvmClients(): Promise<{ publicClient: PublicClient; walletClient: WalletClient; rpc: string }> {
  const rpc = requireEnv("RPC") || requireEnv("HYPEREVM_RPC_URL");
  const chain = defineChain({
    id: 999,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } }
  });
  const pk = getPrivateKey();
  const account = privateKeyToAccount(pk);
  const publicClient = createPublicClient({ chain, transport: http(rpc) }) as PublicClient;
  const walletClient = createWalletClient({ chain, transport: http(rpc), account }) as WalletClient;
  return { publicClient, walletClient, rpc };
}

async function executeEvmSwap(
  pool: `0x${string}`,
  tokenIn: `0x${string}`,
  tokenOut: `0x${string}`,
  amountIn: bigint,
  publicClient: PublicClient,
  walletClient: WalletClient,
  rpc: string
): Promise<{ txHash: `0x${string}`; receipt: any; quote: { amountOut: bigint }; tokenOutDecimals: number; prepTimeMs: number; execTimeMs: number }> {
  const prepStartTime = Date.now();
  console.log(`[EVM] Classifying pool ${pool}...`);
  const traits = await classifyPool(pool, { rpc, preferCache: getEnv("FORCE_RECLASSIFY") !== "true" });
  console.log(`[EVM] Pool traits:`, JSON.stringify(traits, null, 2));

  let profileKey = getEnv("DEX_KEY") as string | undefined;
  const lockedProfile = getLockedProfile(pool);

  if (profileKey) {
    if (lockedProfile && lockedProfile !== profileKey) {
      throw new Error(`profile_lock_violation: pool ${pool} is locked to profile ${lockedProfile}, but user provided ${profileKey}`);
    }
    if (!lockedProfile) {
      setLockedProfile(pool, profileKey);
    }
  } else if (lockedProfile) {
    profileKey = lockedProfile;
    console.log(`[EVM] Using locked profile: ${profileKey}`);
  } else {
    const factory = await getPoolFactory(publicClient, pool);
    console.log(`[EVM] Pool factory: ${factory}`);

    const factoryMatch = ROUTER_PROFILES.find(p =>
      p.factory && p.factory.toLowerCase() === factory.toLowerCase()
    );

    if (factoryMatch) {
      profileKey = factoryMatch.key;
      console.log(`[EVM] Auto-selected DEX profile by factory: ${profileKey}`);
    } else {
      const matchingProfiles = ROUTER_PROFILES.filter(p => {
        if (p.family !== traits.family) return false;
        if (traits.family === "univ3") {
          const variant = traits.variant;
          const profileVariant = p.meta?.variant;
          if (variant === "feeTiered" && profileVariant === "feeTiered") return true;
          if (variant === "tickSpacing" && profileVariant === "tickSpacing") return true;
          if (!variant && !profileVariant) return true;
        }
        return true;
      });

      if (matchingProfiles.length > 0) {
        profileKey = matchingProfiles[0].key;
        console.log(`[EVM] Auto-selected DEX profile by family/variant: ${profileKey}`);
      } else {
        throw new Error(`No matching DEX profile found for factory: ${factory}, family: ${traits.family}, variant: ${traits.variant}`);
      }
    }

    setLockedProfile(pool, profileKey);
    console.log(`[EVM] Profile locked: ${pool} → ${profileKey}`);
  }

  const profile = getProfileByKey(profileKey);
  console.log(`[EVM] Using DEX profile: ${profileKey} (${profile.name})`);

  const adapter = makeEvmAdapter({ publicClient, walletClient }, profile, rpc);

  const plan: SwapPlan = {
    familyKey: profileKey,
    pool,
    tokenIn,
    tokenOut,
    amount: amountIn,
    side: "exactIn",
    recipient: walletClient.account!.address as `0x${string}`,
    slippageBps: Number(getEnv("SLIPPAGE_BPS") ?? 100),
    deadlineSec: Number(getEnv("DEADLINE_SEC") ?? 60),
    ...(traits.fee !== undefined && { fee: traits.fee }),
    ...(traits.tickSpacing !== undefined && { tickSpacing: traits.tickSpacing })
  };

  console.log(`[EVM] Planning swap...`);
  const { quote, tx, execMeta } = await adapter.planAndQuote(plan);
  console.log(`[EVM] Quote:`, {
    amountIn: quote.amountIn.toString(),
    amountOut: quote.amountOut.toString(),
    minOut: quote.minOut.toString(),
    method: quote.method
  });

  let tokenOutDecimals: number;
  try {
    tokenOutDecimals = Number(await publicClient.readContract({
      address: tokenOut,
      abi: ERC20_ABI,
      functionName: "decimals",
      args: []
    }));
  } catch {
    tokenOutDecimals = 18;
  }

  console.log(`[EVM] Executing swap...`);
  const prepEndTime = Date.now();
  const prepTimeMs = prepEndTime - prepStartTime;
  
  const execStartTime = Date.now();
  const res = await adapter.execute({ quote, tx, plan, execMeta });
  console.log(`[EVM] Swap executed: ${res.txHash}`);
  console.log(`[EVM] Waiting for confirmation...`);
  const receipt = await publicClient.waitForTransactionReceipt({ hash: res.txHash });
  const execEndTime = Date.now();
  const execTimeMs = execEndTime - execStartTime;
  
  console.log(`[EVM] Confirmed in block: ${receipt.blockNumber}`);
  console.log(`[EVM] Status: ${receipt.status === "success" ? "SUCCESS" : "FAILED"}`);
  console.log(`[Timer] EVM Swap - Prep: ${(prepTimeMs / 1000).toFixed(3)}s, Exec: ${(execTimeMs / 1000).toFixed(3)}s`);

  return { txHash: res.txHash, receipt, quote, tokenOutDecimals, prepTimeMs, execTimeMs };
}

(async () => {
  const a = parseArgs();
  const flow = (a.flow || getEnv("FLOW") || "").toLowerCase();

  if (flow !== "buy-core-sell-evm" && flow !== "buy-evm-sell-core") {
    console.error("Specify --flow=buy-core-sell-evm or --flow=buy-evm-sell-core (or FLOW env var)");
    process.exit(1);
  }

  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const registry = await loadRegistry();
  const env: EnvDeps = {
    user: getUserAddress(),
    registry,
    market: loadMarket(registry),
    balances: loadBalanceSvc(registry),
    orders: loadOrderSvc(),
    log: console.log
  };

  const { publicClient, walletClient, rpc } = await setupEvmClients();
  const pk = getPrivateKey();
  const { registry: bridgeRegistry, bridge } = createCoreBridgeAdapter(pk, net, rpc, publicClient, walletClient);
  await bridgeRegistry.load();

  // Start timer and track initial balances
  const startTime = Date.now();
  console.log("=== Starting End-to-End Flow ===");
  
  // Get initial balances in stables (USD value)
  const initialBalances = await env.balances.fetchAll(env.user);
  let initialUsdValue = 0;
  for (const stable of CORE_STABLES) {
    const bal = initialBalances.get(stable);
    if (bal) {
      initialUsdValue += Number(bal.free) / 10 ** bal.decimals;
    }
  }
  console.log(`[PnL] Initial USD value: $${initialUsdValue.toFixed(6)}`);

  if (flow === "buy-core-sell-evm") {
    console.log("=== Flow: Buy Core -> Sell EVM ===");

    const coreToken = a.coreToken || requireEnv("CORE_TOKEN");
    const coreAmount = a.coreAmount ? Number(a.coreAmount) : undefined;
    const coreUsd = a.coreUsd ? Number(a.coreUsd) : undefined;

    if (!coreAmount && !coreUsd) {
      console.error("Specify --coreAmount=<number> or --coreUsd=<number> (or CORE_AMOUNT/CORE_USD env vars)");
      process.exit(1);
    }

    const evmPool = (a.evmPool || requireEnv("EVM_POOL")) as `0x${string}`;
    const evmTokenIn = (a.evmTokenIn || requireEnv("EVM_TOKEN_IN")) as `0x${string}`;
    const evmTokenOut = (a.evmTokenOut || requireEnv("EVM_TOKEN_OUT")) as `0x${string}`;
    const evmDecIn = Number(a.evmDecIn || requireEnv("EVM_DEC_IN"));

    console.log(`[Step 1] Buying ${coreAmount || `$${coreUsd}`} of ${coreToken} on Core...`);
    const step1PrepStart = Date.now();
    // Prep time: setup and parameter preparation before calling acquireBaseFast
    // Note: Most prep work (market data, route planning) happens inside acquireBaseFast
    const step1ExecStart = Date.now();
    const step1PrepTimeMs = step1ExecStart - step1PrepStart;
    
    const buyResult = await acquireBaseFast(
      env,
      coreToken,
      coreAmount !== undefined ? { kind: "base", amount: coreAmount } : { kind: "usd", usd: coreUsd! },
      {
        preferredStables: a.stables ? a.stables.split(",") : [...CORE_STABLES],
        minUsd: Number(a.minUsd ?? 10),
        driftBps: Number(a.drift ?? 30),
        fillTimeoutMs: Number(a.timeout ?? 5000),
        aggressionBpsHop1: Number(a.aggr1 ?? 3),
        aggressionBpsHop2: Number(a.aggr2 ?? 4)
      }
    );
    const step1ExecEnd = Date.now();
    const step1ExecTimeMs = step1ExecEnd - step1ExecStart;

    if (!buyResult.ok) {
      console.error(`[Step 1] Failed:`, buyResult);
      process.exit(1);
    }

    console.log(`[Step 1] Success:`, JSON.stringify(buyResult, null, 2));
    console.log(`[Timer] Step 1 (Core Buy) - Prep: ${(step1PrepTimeMs / 1000).toFixed(3)}s, Exec: ${(step1ExecTimeMs / 1000).toFixed(3)}s`);

    // Look up token by EVM address to get the correct symbol for bridging
    const tokenMeta = bridgeRegistry.getByEvmAddress(evmTokenIn);
    const bridgeTokenSym = tokenMeta?.symbol || coreToken;
    
    if (tokenMeta) {
      console.log(`[Step 2] Found token in bridge registry: ${bridgeTokenSym} (EVM: ${evmTokenIn})`);
    } else {
      console.log(`[Step 2] Token not found by EVM address, using provided symbol: ${coreToken}`);
    }
    
    // Fetch actual balance after the buy transaction
    console.log(`[Step 2] Fetching actual balance for ${bridgeTokenSym}...`);
    const balances = await env.balances.fetchAll(env.user);
    const tokenBalance = balances.get(bridgeTokenSym);
    if (!tokenBalance) {
      console.error(`[Step 2] No balance found for ${bridgeTokenSym}`);
      process.exit(1);
    }
    const actualBalance = Number(tokenBalance.free) / 10 ** tokenBalance.decimals;
    console.log(`[Step 2] Actual balance: ${actualBalance} ${bridgeTokenSym}`);
    
    if (actualBalance <= 0) {
      console.error(`[Step 2] Insufficient balance: ${actualBalance} ${bridgeTokenSym}`);
      process.exit(1);
    }
    
    console.log(`[Step 2] Bridging ${actualBalance} ${bridgeTokenSym} from Core to EVM...`);
    const step2Start = Date.now();
    const bridgeResult = await bridge.coreToEvm({
      tokenSym: bridgeTokenSym,
      amountHuman: String(actualBalance)
    });
    const step2TimeMs = Date.now() - step2Start;

    console.log(`[Step 2] Bridge result:`, bridgeResult);
    console.log(`[Timer] Step 2 (Bridge Core→EVM) - Total: ${(step2TimeMs / 1000).toFixed(3)}s`);

    console.log(`[Step 3] Selling ${bridgeTokenSym} on EVM pool ${evmPool}...`);
    const amountIn = parseUnits(String(actualBalance), evmDecIn);
    const sellResult = await executeEvmSwap(
      evmPool,
      evmTokenIn,
      evmTokenOut,
      amountIn,
      publicClient,
      walletClient,
      rpc
    );

    console.log(`[Step 3] Sell result:`, {
      txHash: sellResult.txHash,
      amountOut: sellResult.quote.amountOut.toString(),
      amountOutHuman: (Number(sellResult.quote.amountOut) / 10 ** sellResult.tokenOutDecimals).toFixed(6)
    });
    console.log(`[Timer] Step 3 (EVM Sell) - Prep: ${(sellResult.prepTimeMs / 1000).toFixed(3)}s, Exec: ${(sellResult.execTimeMs / 1000).toFixed(3)}s`);
    
    // Calculate final PnL
    const finalBalances = await env.balances.fetchAll(env.user);
    let finalUsdValue = 0;
    for (const stable of CORE_STABLES) {
      const bal = finalBalances.get(stable);
      if (bal) {
        finalUsdValue += Number(bal.free) / 10 ** bal.decimals;
      }
    }
    
    // Get EVM output token value (if it's HYPE or another token, we need its price)
    // For now, we'll track the output amount and note it
    const outputAmount = Number(sellResult.quote.amountOut) / 10 ** sellResult.tokenOutDecimals;
    const evmOutputToken = evmTokenOut.toLowerCase();
    const isHype = evmOutputToken === "0x5555555555555555555555555555555555555555";
    
    let evmOutputUsdValue = 0;
    if (isHype) {
      // Get HYPE price from Core market
      try {
        const hypePrice = await env.market.bestBidAsk({ base: "HYPE", quote: "USDH" });
        evmOutputUsdValue = outputAmount * hypePrice.midPx;
      } catch {
        // Fallback: assume HYPE ≈ $1 if we can't get price
        evmOutputUsdValue = outputAmount;
      }
    }
    
    const pnl = (finalUsdValue + evmOutputUsdValue) - initialUsdValue;
    const elapsedMs = Date.now() - startTime;
    const elapsedSec = (elapsedMs / 1000).toFixed(2);
    
    console.log("=== Flow Complete ===");
    console.log(`[PnL] Final USD value (Core stables): $${finalUsdValue.toFixed(6)}`);
    if (evmOutputUsdValue > 0) {
      console.log(`[PnL] EVM output value: $${evmOutputUsdValue.toFixed(6)} (${outputAmount.toFixed(6)} ${isHype ? "HYPE" : "tokens"})`);
    }
    console.log(`[PnL] Total PnL: $${pnl.toFixed(6)} (${pnl >= 0 ? "+" : ""}${((pnl / initialUsdValue) * 100).toFixed(2)}%)`);
    console.log(`[Timer] Total elapsed time: ${elapsedSec}s`);
  } else {
    console.log("=== Flow: Buy EVM -> Sell Core ===");

    const evmPool = (a.evmPool || requireEnv("EVM_POOL")) as `0x${string}`;
    const evmTokenIn = (a.evmTokenIn || requireEnv("EVM_TOKEN_IN")) as `0x${string}`;
    const evmTokenOut = (a.evmTokenOut || requireEnv("EVM_TOKEN_OUT")) as `0x${string}`;
    const evmDecIn = Number(a.evmDecIn || requireEnv("EVM_DEC_IN"));
    const evmAmountIn = a.evmAmountIn ? Number(a.evmAmountIn) : Number(requireEnv("EVM_AMOUNT_IN"));
    const coreToken = a.coreToken || requireEnv("CORE_TOKEN");

    console.log(`[Step 1] Buying ${evmAmountIn} of token ${evmTokenIn} on EVM pool ${evmPool}...`);
    const amountIn = parseUnits(String(evmAmountIn), evmDecIn);
    const buyResult = await executeEvmSwap(
      evmPool,
      evmTokenIn,
      evmTokenOut,
      amountIn,
      publicClient,
      walletClient,
      rpc
    );

    console.log(`[Step 1] Buy result:`, {
      txHash: buyResult.txHash,
      amountOut: buyResult.quote.amountOut.toString(),
      amountOutHuman: (Number(buyResult.quote.amountOut) / 10 ** buyResult.tokenOutDecimals).toFixed(6)
    });
    console.log(`[Timer] Step 1 (EVM Buy) - Prep: ${(buyResult.prepTimeMs / 1000).toFixed(3)}s, Exec: ${(buyResult.execTimeMs / 1000).toFixed(3)}s`);

    if (buyResult.receipt.status !== "success") {
      console.error(`[Step 1] Swap failed`);
      process.exit(1);
    }

    // Fetch actual balance on EVM after the swap
    console.log(`[Step 2] Fetching actual EVM balance for ${coreToken}...`);
    let evmTokenDecimals: number;
    try {
      evmTokenDecimals = Number(await publicClient.readContract({
        address: evmTokenOut,
        abi: ERC20_ABI,
        functionName: "decimals",
        args: []
      }));
    } catch {
      evmTokenDecimals = buyResult.tokenOutDecimals;
    }
    
    const actualEvmBalance = await publicClient.readContract({
      address: evmTokenOut,
      abi: ERC20_ABI,
      functionName: "balanceOf",
      args: [walletClient.account!.address]
    }) as bigint;
    
    if (actualEvmBalance <= 0n) {
      console.error(`[Step 2] Insufficient EVM balance: ${actualEvmBalance.toString()} wei`);
      process.exit(1);
    }
    
    // Convert wei to human-readable string without rounding errors
    // Divide the bigint by 10^decimals and format as string to preserve precision
    const divisor = BigInt(10 ** evmTokenDecimals);
    const wholePart = actualEvmBalance / divisor;
    const fractionalPart = actualEvmBalance % divisor;
    
    // Build the human-readable string with exact precision
    let amountToBridge: string;
    if (fractionalPart === 0n) {
      amountToBridge = wholePart.toString();
    } else {
      const fractionalStr = fractionalPart.toString().padStart(evmTokenDecimals, '0');
      // Remove trailing zeros to avoid unnecessary precision
      const trimmedFractional = fractionalStr.replace(/0+$/, '');
      amountToBridge = `${wholePart}.${trimmedFractional || '0'}`;
    }
    
    const actualEvmBalanceHuman = Number(actualEvmBalance) / 10 ** evmTokenDecimals;
    console.log(`[Step 2] Actual EVM balance: ${actualEvmBalanceHuman.toFixed(6)} ${coreToken} (${actualEvmBalance.toString()} wei)`);
    console.log(`[Step 2] Bridging ${amountToBridge} ${coreToken} from EVM to Core...`);
    const step2Start = Date.now();
    const bridgeResult = await bridge.evmToCore({
      tokenSym: coreToken,
      evmToken: evmTokenOut,
      amountHuman: amountToBridge
    });
    const step2TimeMs = Date.now() - step2Start;

    console.log(`[Step 2] Bridge result:`, bridgeResult);
    console.log(`[Timer] Step 2 (Bridge EVM→Core) - Total: ${(step2TimeMs / 1000).toFixed(3)}s`);

    // After bridging, fetch actual Core balance for selling
    console.log(`[Step 3] Fetching actual Core balance for ${coreToken} after bridge...`);
    const balancesAfterBridge = await env.balances.fetchAll(env.user);
    const tokenBalanceAfterBridge = balancesAfterBridge.get(coreToken);
    if (!tokenBalanceAfterBridge) {
      console.error(`[Step 3] No balance found for ${coreToken} on Core after bridge`);
      process.exit(1);
    }
    const actualCoreBalance = Number(tokenBalanceAfterBridge.free) / 10 ** tokenBalanceAfterBridge.decimals;
    console.log(`[Step 3] Actual Core balance: ${actualCoreBalance.toFixed(6)} ${coreToken}`);
    
    if (actualCoreBalance <= 0) {
      console.error(`[Step 3] Insufficient Core balance: ${actualCoreBalance} ${coreToken}`);
      process.exit(1);
    }
    
    console.log(`[Step 3] Selling ${actualCoreBalance.toFixed(6)} ${coreToken} on Core...`);
    const step3PrepStart = Date.now();
    // Prep time: setup before calling sellBaseToStableFast
    // Note: Most prep work (market data, route planning) happens inside sellBaseToStableFast
    const step3ExecStart = Date.now();
    const step3PrepTimeMs = step3ExecStart - step3PrepStart;
    
    const sellResult = await sellBaseToStableFast(
      env,
      coreToken,
      actualCoreBalance,
      {
        preferredStables: a.stables ? a.stables.split(",") : [...CORE_STABLES],
        fillTimeoutMs: Number(a.timeout ?? 5000),
        aggressionBpsHop1: Number(a.aggr1 ?? 1)
      }
    );
    const step3ExecEnd = Date.now();
    const step3ExecTimeMs = step3ExecEnd - step3ExecStart;

    if (!sellResult.ok) {
      console.error(`[Step 3] Failed:`, sellResult);
      process.exit(1);
    }

    console.log(`[Step 3] Success:`, JSON.stringify(sellResult, null, 2));
    console.log(`[Timer] Step 3 (Core Sell) - Prep: ${(step3PrepTimeMs / 1000).toFixed(3)}s, Exec: ${(step3ExecTimeMs / 1000).toFixed(3)}s`);
    
    // Calculate final PnL
    const finalBalances = await env.balances.fetchAll(env.user);
    let finalUsdValue = 0;
    for (const stable of CORE_STABLES) {
      const bal = finalBalances.get(stable);
      if (bal) {
        finalUsdValue += Number(bal.free) / 10 ** bal.decimals;
      }
    }
    
    const pnl = finalUsdValue - initialUsdValue;
    const elapsedMs = Date.now() - startTime;
    const elapsedSec = (elapsedMs / 1000).toFixed(2);
    
    console.log("=== Flow Complete ===");
    console.log(`[PnL] Final USD value: $${finalUsdValue.toFixed(6)}`);
    console.log(`[PnL] Total PnL: $${pnl.toFixed(6)} (${pnl >= 0 ? "+" : ""}${((pnl / initialUsdValue) * 100).toFixed(2)}%)`);
    console.log(`[Timer] Total elapsed time: ${elapsedSec}s`);
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
