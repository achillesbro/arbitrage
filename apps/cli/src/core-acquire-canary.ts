#!/usr/bin/env tsx

import { config } from "dotenv";
import { resolve as resolvePath, dirname } from "path";
import { fileURLToPath } from "url";

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolvePath(__dirname, "../../../.env") });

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
import { performance } from "node:perf_hooks";
import { endpoints, CoreHttp, TokenRegistry, BalanceSvc, MarketData, OrderSvc, CoreWebSocket, mark, measure, getMeasurements, log } from "@arb/hypercore";
import { privateKeyToAccount } from "viem/accounts";
import { spawn } from "child_process";
import { getDaemon } from "./daemon.js";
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

// Loaders
function createWebSocket(): CoreWebSocket {
  const { ws } = endpoints("mainnet");
  const wsClient = new CoreWebSocket(ws);
  // Connect asynchronously (won't block)
  wsClient.connect().catch((err) => {
    console.warn("[ws] Initial connection failed, will retry:", err.message);
  });
  return wsClient;
}

async function connectDaemon(useDaemon: boolean): Promise<ReturnType<typeof getDaemon> | null> {
  if (!useDaemon) return null;

  try {
    const daemon = await getDaemon();
    const health = await daemon.call("health");
    log.info({ health }, "daemon_connected");
    return daemon;
  } catch (e) {
    log.warn({ err: e }, "daemon_connect_failed_spawning");
    // Spawn daemon and retry
    const daemonPath = resolvePath(__dirname, "../../daemon/src/index.ts");
    const child = spawn("tsx", [daemonPath], {
      detached: true,
      stdio: "ignore"
    });
    child.unref();

    // Wait for daemon to start
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 300));
      try {
        const daemon = await getDaemon();
        const health = await daemon.call("health");
        log.info({ health }, "daemon_connected_after_spawn");
        return daemon;
      } catch {
        // Continue retrying
      }
    }
    log.warn("daemon_spawn_timeout_fallback");
    return null;
  }
}

function loadMarket(registry: TokenRegistry, ws?: CoreWebSocket, daemon?: Awaited<ReturnType<typeof getDaemon>> | null): IMarketData {
  const { rest } = endpoints("mainnet");
  const infoUrl = `${rest}/info`;
  const httpc = new CoreHttp(infoUrl, "");
  const market = new MarketData(httpc, ws, daemon ?? undefined);

  return {
    async bestBidAsk(pair: { base: string; quote: string }) {
      // Use core method that handles daemon fallback
      return market.bestBidAskBySymbols(pair.base, pair.quote, registry);
    }
  };
}

function loadBalanceSvc(registry: TokenRegistry, ws?: CoreWebSocket, daemon?: Awaited<ReturnType<typeof getDaemon>> | null): IBalanceSvc {
  const { rest } = endpoints("mainnet");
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

function loadOrderSvc(ws?: CoreWebSocket, daemon?: Awaited<ReturnType<typeof getDaemon>> | null): IOrderSvc {
  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE_KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;
  const orderSvc = new OrderSvc(pk, ws, daemon ?? undefined);
  const SUBMIT_VIA_DAEMON = process.argv.includes("--submit-via-daemon");

  return {
    async placeLimitIOC(params: {
      assetId: number;
      isBuy: boolean;
      limitPx: number;
      sz: number;
      szDecimals: number;
      tif: "IOC" | "GTC";
    }) {
      // Use core method that handles routing automatically
      return orderSvc.placeLimitIOCAuto(params, SUBMIT_VIA_DAEMON);
    },
    async waitFill(orderId: string, timeoutMs?: number) {
      // Use core method that handles daemon fallback
      return orderSvc.waitFill(orderId, timeoutMs);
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

(async () => {
  mark("start");
  const a = parseArgs();
  const useDaemon = a["use-daemon"] === "true" || process.env.DAEMON === "1";
  const quiet = a.quiet === "true";

  const mode = (a.mode ?? "buy") as "buy" | "sell";
  const target = (a.target ?? "HYPE").toString();
  const usd = a.usd ? Number(a.usd) : undefined;
  const base = a.base ? Number(a.base) : undefined;
  const SUBMIT_VIA_DAEMON = process.argv.includes("--submit-via-daemon");

  // Connect to daemon if requested
  let daemon: Awaited<ReturnType<typeof getDaemon>> | null = null;
  if (useDaemon) {
    performance.mark("cli_start");
    mark("daemon_connect");
    daemon = await connectDaemon(true);
    if (daemon) {
      performance.mark("daemon_connected");
      measure("daemon_connect", "start", "daemon_connect");
      // Wait for daemon readiness using core method
      await daemon.waitForReady(1000);
    }
  }

  mark("registry_load");
  const { rest } = endpoints("mainnet");
  const infoUrl = `${rest}/info`;
  const exchangeUrl = `${rest}/exchange`;
  const httpc = new CoreHttp(infoUrl, exchangeUrl);
  const registry = new TokenRegistry(httpc);
  
  // Use core method that handles daemon fallback
  await registry.loadWithDaemon(daemon ?? undefined);
  const registryTyped = registry as TokenRegistry & ITokenRegistry;
  measure("registry_load", "start", "registry_load");
  
  // Create shared WebSocket client (fallback if no daemon)
  const ws = useDaemon && daemon ? undefined : createWebSocket();
  if (ws) {
    mark("ws_connect");
    await new Promise(resolve => setTimeout(resolve, 500));
    measure("ws_connect", "start", "ws_connect");
  }
  
  const env: EnvDeps = {
    user: getUserAddress(),
    registry: registryTyped,
    market: loadMarket(registryTyped, ws, daemon),
    balances: loadBalanceSvc(registryTyped, ws, daemon),
    orders: loadOrderSvc(ws, daemon),
    log: quiet ? () => {} : (msg: string) => log.info({ msg })
  };
  
  // Cleanup on exit
  const cleanup = () => {
    if (daemon) daemon.disconnect();
    if (ws) ws.disconnect();
  };
  process.on("SIGINT", () => { cleanup(); process.exit(0); });
  process.on("SIGTERM", () => { cleanup(); process.exit(0); });

  mark("route");
  if (mode === "buy") {
    if (usd === undefined && base === undefined) {
      console.error("specify --usd=<number> or --base=<number>");
      process.exit(1);
    }

    performance.mark("order_submitted");
    mark("submit");
    const res = await acquireBaseFast(
      env,
      target,
      usd !== undefined ? { kind: "usd", usd } : { kind: "base", amount: base! },
      {
        preferredStables: a.stables ? a.stables.split(",") : [...CORE_STABLES],
        minUsd: Number(a.minUsd ?? 10),
        driftBps: Number(a.drift ?? 30),
        fillTimeoutMs: Number(a.timeout ?? 5000),
        aggressionBpsHop1: Number(a.aggr1 ?? 3),
        aggressionBpsHop2: Number(a.aggr2 ?? 4)
      }
    );
    performance.mark("fill_received");
    mark("filled");

    if (res.ok && res.fills) {
      measure("place_to_fill", "submit", "filled");
      const fills = res.fills.map(f => `${f.side} ${f.base} ${f.pair} @ ${f.px.toFixed(4)}`).join(", ");
      
      // Log perf timings if daemon was used
      if (daemon && !quiet) {
        try {
          const connectMs = performance.measure("m1", "cli_start", "daemon_connected").duration;
          const submitToFillMs = performance.measure("m2", "order_submitted", "fill_received").duration;
          log.info({ timings: { connect_ms: connectMs, submit_to_fill_ms: submitToFillMs } });
        } catch {}
      }
      
      if (quiet) {
        log.info({ ok: true, hops: res.hops, fills });
      } else {
        console.log(JSON.stringify(res, null, 2));
      }
    } else {
      if (quiet) {
        log.error({ error: res.error, detail: (res as any).detail });
      } else {
    console.log(JSON.stringify(res, null, 2));
      }
    }
  } else {
    if (base === undefined) {
      console.error("sell mode requires --base=<number> for amount of BASE to sell");
      process.exit(1);
    }

    performance.mark("order_submitted");
    mark("submit");
    const res = await sellBaseToStableFast(
      env,
      target,
      base,
      {
        preferredStables: a.stables ? a.stables.split(",") : [...CORE_STABLES],
        fillTimeoutMs: Number(a.timeout ?? 5000),
        aggressionBpsHop1: Number(a.aggr1 ?? 1)
      }
    );
    performance.mark("fill_received");
    mark("filled");

    if (res.ok && res.fills) {
      measure("place_to_fill", "submit", "filled");
      const fills = res.fills.map(f => `${f.side} ${f.base} ${f.pair} @ ${f.px.toFixed(4)}`).join(", ");
      
      // Log perf timings if daemon was used
      if (daemon && !quiet) {
        try {
          const connectMs = performance.measure("m1", "cli_start", "daemon_connected").duration;
          const submitToFillMs = performance.measure("m2", "order_submitted", "fill_received").duration;
          log.info({ timings: { connect_ms: connectMs, submit_to_fill_ms: submitToFillMs } });
        } catch {}
      }
      
      if (quiet) {
        log.info({ ok: true, hops: res.hops, fills });
      } else {
        console.log(JSON.stringify(res, null, 2));
      }
    } else {
      if (quiet) {
        log.error({ error: res.error, detail: (res as any).detail });
      } else {
    console.log(JSON.stringify(res, null, 2));
  }
    }
  }

  measure("total", "start", "filled");
  const measurements = getMeasurements();
  if (!quiet && measurements.length > 0) {
    log.info({ perf: measurements }, "timings");
  }
  
  cleanup();
  process.exit(0);
})().catch((e) => {
  log.error({ err: e }, "cli_error");
  process.exit(1);
});
