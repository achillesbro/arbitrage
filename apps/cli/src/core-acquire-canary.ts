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
import { endpoints, CoreHttp, TokenRegistry, BalanceSvc, MarketData, OrderSvc } from "@arb/hypercore";
import { privateKeyToAccount } from "viem/accounts";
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
async function loadRegistry(): Promise<TokenRegistry & ITokenRegistry> {
  const { rest } = endpoints("mainnet");
  const infoUrl = `${rest}/info`;
  const exchangeUrl = `${rest}/exchange`;
  const httpc = new CoreHttp(infoUrl, exchangeUrl);
  const registry = new TokenRegistry(httpc);
  await registry.load();
  return registry as TokenRegistry & ITokenRegistry;
}

function loadMarket(registry: TokenRegistry): IMarketData {
  const { rest } = endpoints("mainnet");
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
  const { rest } = endpoints("mainnet");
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

(async () => {
  const a = parseArgs();

  const mode = (a.mode ?? "buy") as "buy" | "sell";
  const target = (a.target ?? "HYPE").toString();
  const usd = a.usd ? Number(a.usd) : undefined;
  const base = a.base ? Number(a.base) : undefined;

  const registry = await loadRegistry();
  const env: EnvDeps = {
    user: getUserAddress(),
    registry,
    market: loadMarket(registry),
    balances: loadBalanceSvc(registry),
    orders: loadOrderSvc(),
    log: console.log
  };

  if (mode === "buy") {
    if (usd === undefined && base === undefined) {
      console.error("specify --usd=<number> or --base=<number>");
      process.exit(1);
    }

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

    console.log(JSON.stringify(res, null, 2));
  } else {
    if (base === undefined) {
      console.error("sell mode requires --base=<number> for amount of BASE to sell");
      process.exit(1);
    }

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

    console.log(JSON.stringify(res, null, 2));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
