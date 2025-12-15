#!/usr/bin/env tsx

import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { spawn } from "child_process";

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
import { CORE_STABLES, DaemonClient } from "@arb/hypercore";
import { endpoints, CoreHttp, TokenRegistry, BalanceSvc, MarketData, OrderSvc, ERC20_ABI, CoreWebSocket } from "@arb/hypercore";
import { createCoreBridgeAdapter } from "@amm-arb-bot/core";
import { createPublicClient, createWalletClient, http, parseUnits, defineChain, type PublicClient, type WalletClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { getProfileByKey, makeEvmAdapter, classifyPool, getLockedProfile, setLockedProfile, getPoolFactory, ROUTER_PROFILES } from "@amm-arb-bot/core";
import type { SwapPlan } from "@amm-arb-bot/core";
import process from "node:process";

// Mode configuration from CLI/env
const USE_DAEMON = process.argv.includes("--use-daemon") || process.env.USE_DAEMON === "true";
const USE_WS = process.argv.includes("--use-ws") || process.env.USE_WS === "true";
// Default to submitting via daemon if --use-daemon is set, unless explicitly disabled
const SUBMIT_VIA_DAEMON = process.argv.includes("--no-submit-via-daemon") 
  ? false 
  : (process.argv.includes("--submit-via-daemon") || USE_DAEMON);

// Timing infrastructure
interface Timings {
  daemonConnect?: number;
  wsConnect?: number;
  registryLoad?: number;
  step1Prep?: number;
  step1Exec?: number;
  step2Bridge?: number;
  step3Prep?: number;
  step3Exec?: number;
  evmConfirm?: number;
  total?: number;
}

const timings: Timings = {};
const perfMarks: Record<string, number> = {};

function mark(name: string): void {
  perfMarks[name] = Date.now();
}

function measureSince(name: string, startMark: string): number {
  const duration = Date.now() - (perfMarks[startMark] ?? Date.now());
  return duration;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(3)}s`;
}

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

// Daemon connection helper
async function connectDaemon(): Promise<DaemonClient | null> {
  if (!USE_DAEMON) return null;

  try {
    const daemon = new DaemonClient();
    await daemon.connect();
    const health = await daemon.call("health");
    console.log(`[DAEMON] Connected, health:`, JSON.stringify(health));
    return daemon;
  } catch (e: any) {
    console.log(`[DAEMON] Initial connect failed: ${e.message}, spawning...`);
    // Spawn daemon and retry
    const daemonPath = resolve(__dirname, "../../daemon/src/index.ts");
    const child = spawn("tsx", [daemonPath], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();

    // Wait for daemon to start
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 300));
      try {
        const daemon = new DaemonClient();
        await daemon.connect();
        const health = await daemon.call("health");
        console.log(`[DAEMON] Connected after spawn, health:`, JSON.stringify(health));
        return daemon;
      } catch {
        // Continue retrying
      }
    }
    console.log(`[DAEMON] Spawn timeout, falling back to HTTP`);
    return null;
  }
}

// WebSocket connection helper
function createWebSocket(): CoreWebSocket {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { ws } = endpoints(net);
  const wsClient = new CoreWebSocket(ws);
  wsClient.connect().catch((err) => {
    console.warn("[WS] Initial connection failed, will retry:", err.message);
  });
  return wsClient;
}

// Loaders
async function loadRegistry(daemon?: DaemonClient | null): Promise<TokenRegistry & ITokenRegistry> {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const exchangeUrl = `${rest}/exchange`;
  const httpc = new CoreHttp(infoUrl, exchangeUrl);
  const registry = new TokenRegistry(httpc);
  
  // Use daemon fallback if available
  const source = await registry.loadWithDaemon(daemon ?? undefined);
  console.log(`[REGISTRY] Loaded via: ${source}`);
  
  return registry as TokenRegistry & ITokenRegistry;
}

function loadMarket(registry: TokenRegistry, ws?: CoreWebSocket, daemon?: DaemonClient | null): IMarketData {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const httpc = new CoreHttp(infoUrl, "");
  const market = new MarketData(httpc, ws, daemon ?? undefined);

  return {
    async bestBidAsk(pair: { base: string; quote: string }) {
      // Use optimized method that handles daemon/ws fallback
      return market.bestBidAskBySymbols(pair.base, pair.quote, registry);
    }
  };
}

function loadBalanceSvc(registry: TokenRegistry, ws?: CoreWebSocket, daemon?: DaemonClient | null): IBalanceSvc {
  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const httpc = new CoreHttp(infoUrl, "");
  const balanceSvc = new BalanceSvc(httpc, registry, ws, daemon ?? undefined);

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

function loadOrderSvc(ws?: CoreWebSocket, daemon?: DaemonClient | null): IOrderSvc & { cancel: (assetId: number, orderId: string) => Promise<void> } {
  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE_KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;
  const orderSvc = new OrderSvc(pk, ws, daemon ?? undefined);

  return {
    async placeLimitIOC(params: {
      assetId: number;
      isBuy: boolean;
      limitPx: number;
      sz: number;
      szDecimals: number;
      tif: "IOC" | "GTC";
    }) {
      // Use auto method that routes via daemon/ws when available
      return orderSvc.placeLimitIOCAuto(params, SUBMIT_VIA_DAEMON);
    },
    async waitFill(orderId: string, timeoutMs?: number) {
      return orderSvc.waitFill(orderId, timeoutMs ?? 5000);
    },
    async cancel(assetId: number, orderId: string) {
      return orderSvc.cancel(assetId, orderId);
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
  const rpc = getEnv("RPC") || getEnv("HYPEREVM_RPC_URL");
  if (!rpc) throw new Error("Missing required env var: RPC or HYPEREVM_RPC_URL");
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
  rpc: string,
  daemon?: DaemonClient | null
): Promise<{ txHash: `0x${string}`; receipt: any; quote: { amountOut: bigint }; tokenOutDecimals: number; prepTimeMs: number; execTimeMs: number; confirmMethod: string }> {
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
  
  let receipt: any;
  let confirmMethod = "http_polling";
  
  // Try daemon's hot WS first (fastest) if available
  if (daemon) {
    try {
      const evmReady = await daemon.isEvmWsReady();
      if (evmReady) {
        console.log(`[EVM] Using daemon WS for confirmation...`);
        const daemonResult = await daemon.evmWaitForTx(res.txHash, 30_000);
        receipt = {
          blockNumber: BigInt(daemonResult.receipt.blockNumber),
          transactionHash: daemonResult.receipt.transactionHash,
          status: daemonResult.receipt.status === "success" || daemonResult.receipt.status === "0x1" ? "success" : "reverted",
          gasUsed: BigInt(daemonResult.receipt.gasUsed),
        };
        confirmMethod = `daemon_ws (${daemonResult.confirmTime}ms)`;
      } else {
        console.log(`[EVM] Daemon WS not ready, falling back to HTTP...`);
        receipt = await publicClient.waitForTransactionReceipt({ hash: res.txHash });
      }
    } catch (e: any) {
      console.log(`[EVM] Daemon confirm failed: ${e.message?.slice(0, 50)}, falling back to HTTP...`);
      receipt = await publicClient.waitForTransactionReceipt({ hash: res.txHash });
    }
  } else {
    receipt = await publicClient.waitForTransactionReceipt({ hash: res.txHash });
  }
  
  const execEndTime = Date.now();
  const execTimeMs = execEndTime - execStartTime;
  
  console.log(`[EVM] Confirmed in block: ${receipt.blockNumber}`);
  console.log(`[EVM] Status: ${receipt.status === "success" ? "SUCCESS" : "FAILED"}`);
  console.log(`[EVM] Confirm method: ${confirmMethod}`);
  console.log(`[Timer] EVM Swap - Prep: ${(prepTimeMs / 1000).toFixed(3)}s, Exec: ${(execTimeMs / 1000).toFixed(3)}s`);

  return { txHash: res.txHash, receipt, quote, tokenOutDecimals, prepTimeMs, execTimeMs, confirmMethod };
}

(async () => {
  const a = parseArgs();
  const flow = (a.flow || getEnv("FLOW") || "").toLowerCase();

  if (flow !== "buy-core-sell-evm" && flow !== "buy-evm-sell-core") {
    console.error("Specify --flow=buy-core-sell-evm or --flow=buy-evm-sell-core (or FLOW env var)");
    console.error("");
    console.error("Mode flags:");
    console.error("  --use-daemon     Use daemon for faster market data/order routing (or USE_DAEMON=true)");
    console.error("  --use-ws         Use WebSocket for real-time updates (or USE_WS=true)");
    console.error("  --submit-via-daemon  Submit orders through daemon (default: enabled when --use-daemon is set)");
    console.error("  --no-submit-via-daemon  Disable order submission via daemon (use HTTP instead)");
    process.exit(1);
  }

  const net = (getEnv("NET") || "mainnet") as "mainnet" | "testnet";
  
  // Start global timer
  mark("start");
  const startTime = Date.now();
  
  console.log("=== Starting End-to-End Flow ===");
  const modeStr = USE_DAEMON ? "DAEMON" : "HTTP";
  const dataStr = USE_WS ? "WS" : "POLLING";
  const submitStr = SUBMIT_VIA_DAEMON ? "DAEMON" : "HTTP";
  console.log(`Mode: ${modeStr} (data: ${dataStr}, orders: ${submitStr})`);
  
  // Connect daemon if enabled (non-blocking)
  mark("daemon_connect");
  let daemon: DaemonClient | null = null;
  if (USE_DAEMON) {
    daemon = await connectDaemon();
    if (daemon) {
      timings.daemonConnect = measureSince("daemon_connect", "daemon_connect");
      await daemon.waitForReady(1000);
    }
  }
  
  // Create WebSocket if enabled (and no daemon)
  mark("ws_connect");
  let ws: CoreWebSocket | undefined;
  if (USE_WS && !daemon) {
    ws = createWebSocket();
    await new Promise(r => setTimeout(r, 500)); // Wait for connection
    timings.wsConnect = measureSince("ws_connect", "ws_connect");
  }
  
  // Load registry
  mark("registry_load");
  const registry = await loadRegistry(daemon);
  timings.registryLoad = measureSince("registry_load", "registry_load");
  
  const env: EnvDeps = {
    user: getUserAddress(),
    registry,
    market: loadMarket(registry, ws, daemon),
    balances: loadBalanceSvc(registry, ws, daemon),
    orders: loadOrderSvc(ws, daemon),
    log: console.log
  };
  
  // Cleanup handler
  const cleanup = () => {
    if (daemon) daemon.disconnect();
    if (ws) ws.disconnect();
  };
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });

  const { publicClient, walletClient, rpc } = await setupEvmClients();
  const pk = getPrivateKey();
  const { registry: bridgeRegistry, bridge } = createCoreBridgeAdapter(pk, net, rpc, publicClient, walletClient, daemon);
  await bridgeRegistry.load();
  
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
    mark("step1_start");
    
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
    timings.step1Exec = measureSince("step1_exec", "step1_start");

    if (!buyResult.ok) {
      console.error(`[Step 1] Failed:`, buyResult);
      cleanup();
      process.exit(1);
    }

    console.log(`[Step 1] Success:`, JSON.stringify(buyResult, null, 2));
    console.log(`[Timer] Step 1 (Core Buy) - Total: ${formatDuration(timings.step1Exec)}`);

    // Look up token by EVM address to get the correct symbol for bridging
    const tokenMeta = bridgeRegistry.getByEvmAddress(evmTokenIn);
    const bridgeTokenSym = tokenMeta?.symbol || coreToken;
    
    if (tokenMeta) {
      console.log(`[Step 2] Found token in bridge registry: ${bridgeTokenSym} (EVM: ${evmTokenIn})`);
    } else {
      console.log(`[Step 2] Token not found by EVM address, using provided symbol: ${coreToken}`);
    }
    
    // Use chained amount from fill result instead of fetching balance
    // This is faster since we already have the confirmed fill amount
    const fillResult = buyResult.fills?.[buyResult.fills.length - 1]; // Last fill is the target token
    if (!fillResult || fillResult.base <= 0) {
      console.error(`[Step 2] No fill amount from Core buy`);
      cleanup();
      process.exit(1);
    }
    // Apply minimal buffer: fill.base may exceed actual credited amount due to szDecimals truncation
    // Use floor rounding to the token's typical precision (2 decimals conservative)
    const rawFillAmount = fillResult.base;
    const actualBalance = Math.floor(rawFillAmount * 100) / 100; // Floor to 2 decimals
    console.log(`[Step 2] Using chained amount from fill: ${rawFillAmount.toFixed(6)} ${bridgeTokenSym} (bridging ${actualBalance.toFixed(6)})`);
    
    console.log(`[Step 2] Bridging ${actualBalance.toFixed(6)} ${bridgeTokenSym} from Core to EVM...`);
    mark("step2_start");
    const bridgeResult = await bridge.coreToEvm({
      tokenSym: bridgeTokenSym,
      amountHuman: String(actualBalance)
    });
    timings.step2Bridge = measureSince("step2_bridge", "step2_start");

    console.log(`[Step 2] Bridge result:`, bridgeResult);
    console.log(`[Timer] Step 2 (Bridge Core→EVM) - Total: ${formatDuration(timings.step2Bridge)}`);

    // Use chained amount from bridge (or fallback to input amount)
    // Use floor rounding to avoid precision mismatch (6 decimals = EVM precision)
    const rawEvmAmount = bridgeResult.amountCredited ?? actualBalance;
    const evmAmountToSell = Math.floor(rawEvmAmount * 1e6) / 1e6;
    console.log(`[Step 3] Using chained amount: ${rawEvmAmount.toFixed(6)} ${bridgeTokenSym} (selling ${evmAmountToSell.toFixed(6)})`);
    console.log(`[Step 3] Selling ${bridgeTokenSym} on EVM pool ${evmPool}...`);
    mark("step3_start");
    const amountIn = parseUnits(evmAmountToSell.toFixed(evmDecIn), evmDecIn);
    const sellResult = await executeEvmSwap(
      evmPool,
      evmTokenIn,
      evmTokenOut,
      amountIn,
      publicClient,
      walletClient,
      rpc,
      daemon
    );
    timings.step3Prep = sellResult.prepTimeMs;
    timings.step3Exec = sellResult.execTimeMs;

    console.log(`[Step 3] Sell result:`, {
      txHash: sellResult.txHash,
      amountOut: sellResult.quote.amountOut.toString(),
      amountOutHuman: (Number(sellResult.quote.amountOut) / 10 ** sellResult.tokenOutDecimals).toFixed(6),
      confirmMethod: sellResult.confirmMethod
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
        // Fallback: use output amount directly if price unavailable
        evmOutputUsdValue = 0;
        console.log(`[PnL] Warning: Could not get HYPE price, EVM output not valued`);
      }
    }
    
    const pnl = (finalUsdValue + evmOutputUsdValue) - initialUsdValue;
    const elapsedMs = Date.now() - startTime;
    timings.total = elapsedMs;
    
    console.log("=== Flow Complete ===");
    console.log(`[PnL] Final USD value (Core stables): $${finalUsdValue.toFixed(6)}`);
    if (evmOutputUsdValue > 0) {
      console.log(`[PnL] EVM output value: $${evmOutputUsdValue.toFixed(6)} (${outputAmount.toFixed(6)} ${isHype ? "HYPE" : "tokens"})`);
    }
    console.log(`[PnL] Total PnL: $${pnl.toFixed(6)} (${pnl >= 0 ? "+" : ""}${((pnl / initialUsdValue) * 100).toFixed(2)}%)`);
    console.log("");
    console.log("=== TIMING SUMMARY ===");
    const modeStr = USE_DAEMON ? "DAEMON" : "HTTP";
    const dataStr = USE_WS ? "WS" : "POLLING";
    const submitStr = SUBMIT_VIA_DAEMON ? "DAEMON" : "HTTP";
    console.log(`Mode: ${modeStr} (data: ${dataStr}, orders: ${submitStr})`);
    if (timings.daemonConnect) console.log(`  Daemon connect: ${formatDuration(timings.daemonConnect)}`);
    if (timings.wsConnect) console.log(`  WS connect:     ${formatDuration(timings.wsConnect)}`);
    if (timings.registryLoad) console.log(`  Registry load:  ${formatDuration(timings.registryLoad)}`);
    console.log(`  Step 1 (Core Buy):   ${formatDuration(timings.step1Exec ?? 0)}`);
    console.log(`  Step 2 (Bridge):     ${formatDuration(timings.step2Bridge ?? 0)}`);
    console.log(`  Step 3 (EVM Sell):   Prep ${formatDuration(timings.step3Prep ?? 0)}, Exec ${formatDuration(timings.step3Exec ?? 0)}`);
    console.log(`  TOTAL:               ${formatDuration(timings.total)}`);
    console.log("=====================");
    
    cleanup();
  } else {
    console.log("=== Flow: Buy EVM -> Sell Core ===");

    const evmPool = (a.evmPool || requireEnv("EVM_POOL")) as `0x${string}`;
    const evmTokenIn = (a.evmTokenIn || requireEnv("EVM_TOKEN_IN")) as `0x${string}`;
    const evmTokenOut = (a.evmTokenOut || requireEnv("EVM_TOKEN_OUT")) as `0x${string}`;
    const evmDecIn = Number(a.evmDecIn || requireEnv("EVM_DEC_IN"));
    const evmAmountIn = a.evmAmountIn ? Number(a.evmAmountIn) : Number(requireEnv("EVM_AMOUNT_IN"));
    const coreToken = a.coreToken || requireEnv("CORE_TOKEN");

    console.log(`[Step 1] Buying ${evmAmountIn} of token ${evmTokenIn} on EVM pool ${evmPool}...`);
    mark("step1_start");
    const amountIn = parseUnits(String(evmAmountIn), evmDecIn);
    const buyResult = await executeEvmSwap(
      evmPool,
      evmTokenIn,
      evmTokenOut,
      amountIn,
      publicClient,
      walletClient,
      rpc,
      daemon
    );
    timings.step1Prep = buyResult.prepTimeMs;
    timings.step1Exec = buyResult.execTimeMs;

    console.log(`[Step 1] Buy result:`, {
      txHash: buyResult.txHash,
      amountOut: buyResult.quote.amountOut.toString(),
      amountOutHuman: (Number(buyResult.quote.amountOut) / 10 ** buyResult.tokenOutDecimals).toFixed(6),
      confirmMethod: buyResult.confirmMethod
    });
    console.log(`[Timer] Step 1 (EVM Buy) - Prep: ${formatDuration(buyResult.prepTimeMs)}, Exec: ${formatDuration(buyResult.execTimeMs)}`);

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
    mark("step2_start");
    const bridgeResult = await bridge.evmToCore({
      tokenSym: coreToken,
      evmToken: evmTokenOut,
      amountHuman: amountToBridge
    });
    timings.step2Bridge = measureSince("step2_bridge", "step2_start");

    console.log(`[Step 2] Bridge result:`, bridgeResult);
    console.log(`[Timer] Step 2 (Bridge EVM→Core) - Total: ${formatDuration(timings.step2Bridge)}`);

    // Use credited amount from bridge (chained output) instead of fetching balance
    // This is faster and more reliable since we already confirmed the transfer via WS
    const actualCoreBalance = bridgeResult.amountCredited;
    if (!actualCoreBalance || actualCoreBalance <= 0) {
      console.error(`[Step 3] Bridge did not return credited amount, cannot proceed`);
      cleanup();
      process.exit(1);
    }
    
    // Floor to 2 decimals to match szDecimals truncation (most tokens use 1-2 decimals)
    const sellAmount = Math.floor(actualCoreBalance * 100) / 100;
    console.log(`[Step 3] Using chained amount from bridge: ${actualCoreBalance.toFixed(6)} ${coreToken} (selling ${sellAmount.toFixed(6)} with floor rounding)`);
    
    console.log(`[Step 3] Selling ${sellAmount.toFixed(6)} ${coreToken} on Core...`);
    mark("step3_start");
    
    const sellResult = await sellBaseToStableFast(
      env,
      coreToken,
      sellAmount,
      {
        preferredStables: a.stables ? a.stables.split(",") : [...CORE_STABLES],
        fillTimeoutMs: Number(a.timeout ?? 5000),
        aggressionBpsHop1: Number(a.aggr1 ?? 1)
      }
    );
    timings.step3Exec = measureSince("step3_exec", "step3_start");

    if (!sellResult.ok) {
      console.error(`[Step 3] Failed:`, sellResult);
      cleanup();
      process.exit(1);
    }

    console.log(`[Step 3] Success:`, JSON.stringify(sellResult, null, 2));
    console.log(`[Timer] Step 3 (Core Sell) - Total: ${formatDuration(timings.step3Exec)}`);
    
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
    timings.total = elapsedMs;
    
    console.log("=== Flow Complete ===");
    console.log(`[PnL] Final USD value: $${finalUsdValue.toFixed(6)}`);
    console.log(`[PnL] Total PnL: $${pnl.toFixed(6)} (${pnl >= 0 ? "+" : ""}${((pnl / initialUsdValue) * 100).toFixed(2)}%)`);
    console.log("");
    console.log("=== TIMING SUMMARY ===");
    console.log(`Mode: ${modeStr} (data: ${dataStr}, orders: ${submitStr})`);
    if (timings.daemonConnect) console.log(`  Daemon connect: ${formatDuration(timings.daemonConnect)}`);
    if (timings.wsConnect) console.log(`  WS connect:     ${formatDuration(timings.wsConnect)}`);
    if (timings.registryLoad) console.log(`  Registry load:  ${formatDuration(timings.registryLoad)}`);
    console.log(`  Step 1 (EVM Buy):    Prep ${formatDuration(timings.step1Prep ?? 0)}, Exec ${formatDuration(timings.step1Exec ?? 0)}`);
    console.log(`  Step 2 (Bridge):     ${formatDuration(timings.step2Bridge ?? 0)}`);
    console.log(`  Step 3 (Core Sell):  ${formatDuration(timings.step3Exec ?? 0)}`);
    console.log(`  TOTAL:               ${formatDuration(timings.total)}`);
    console.log("=====================");
    
    cleanup();
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
