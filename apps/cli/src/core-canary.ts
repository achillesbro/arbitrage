import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, "../../../.env") });

import { endpoints, CoreHttp, TokenRegistry, BalanceSvc } from "@arb/hypercore";
import { createHyperCoreBindings } from "@amm-arb-bot/core";
import { privateKeyToAccount } from "viem/accounts";
import process from "node:process";

// ARGs: --base=HYPE --quote=USDC --side=buy --px=1.01 --sz=5 --tif=IOC
function arg(key: string, def?: string) {
  const f = process.argv.find(a => a.startsWith(`--${key}=`));
  return f ? f.split("=")[1] : def;
}

async function main() {
  const baseSym = arg("base")!;
  const quoteSym = arg("quote")!;
  const side = arg("side", "buy")!;
  const pxArg = arg("px");
  const szArg = arg("sz");
  const quoteAmountArg = arg("quoteAmount"); // New: quote currency amount (e.g., 10 USDC)
  const tif = (arg("tif", "IOC")! as "IOC" | "GTC");

  // Reuse existing EVM private key env (no new .env keys)
  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;

  // Derive address from private key (same address works for both Core and EVM)
  const account = privateKeyToAccount(pk);
  const address: `0x${string}` = account.address;

  // Endpoints
  const { rest } = endpoints("mainnet");
  const infoUrl = `${rest}/info`;
  const exchangeUrl = `${rest}/exchange`;
  const httpc = new CoreHttp(infoUrl, exchangeUrl);

  const registry = new TokenRegistry(httpc);
  await registry.load();

  // Debug: list available tokens if token not found
  const base = registry.getBySymbol(baseSym);
  if (!base) {
    console.error(`Token "${baseSym}" not found`);
    throw new Error(`Token "${baseSym}" not found`);
  }
  const quote = registry.getBySymbol(quoteSym);
  if (!quote) {
    console.error(`Token "${quoteSym}" not found`);
    throw new Error(`Token "${quoteSym}" not found`);
  }
  
  // Get pair metadata for display
  const pair = registry.requirePairBySymbols(baseSym, quoteSym);
  
  const balances = new BalanceSvc(httpc, registry);
  
  // Use adapter for order placement and market data (contains all production logic: price crossing, min value, etc.)
  const { execApi, marketApi } = createHyperCoreBindings(pk, "mainnet");

  // Pre-trade info
  const bals = await balances.fetchAll(address);
  const bbal = bals.find(b => {
    // For buy orders, need quote token; for sell, need base token
    const neededSymbol = side === "buy" ? quote.symbol : base.symbol;
    // Match by symbol or token ID
    return b.symbol === neededSymbol || b.tokenId === (side === "buy" ? quote.id : base.id);
  });
  console.log("Balance snapshot:", bbal);
  console.log(`Pair: ${pair.baseSym}/${pair.quoteSym} (index: ${pair.pairIndex}, assetId: ${pair.assetId})`);

  // Get market data for display (adapter will fetch again if needed for order placement)
  let bba: { bidPx: number; askPx: number; midPx: number } | null = null;
  try {
    bba = await marketApi.bestBidAsk(baseSym, quoteSym);
    console.log("Market BBA:", bba);
  } catch (e) {
    console.warn("Market data unavailable:", e instanceof Error ? e.message : String(e));
  }

  // Prepare order params (adapter handles price crossing, min value, etc.)
  const orderParams: Parameters<typeof execApi.placeIOC>[0] = {
    baseSym,
    quoteSym,
    side: side as "buy" | "sell",
  };
  
  if (quoteAmountArg) {
    // Auto-calculate: adapter will use market data and handle price crossing
    orderParams.quoteAmount = Number(quoteAmountArg);
    console.log(`Placing ${side} order with quoteAmount: ${orderParams.quoteAmount} ${quoteSym}`);
  } else if (pxArg && szArg) {
    // Manual: use provided price and size
    orderParams.limitPx = Number(pxArg);
    orderParams.sz = Number(szArg);
    console.log(`Placing ${side} order: ${orderParams.sz} ${baseSym} @ ${orderParams.limitPx} ${quoteSym}`);
  } else {
    throw new Error("Either provide --px and --sz, or --quoteAmount");
  }

  // Place order via adapter (contains all production logic)
  const res = await execApi.placeIOC(orderParams);

  if (!res.ok) {
    console.error("Order error:", res.err);
    process.exit(2);
  }

  console.log("Order placed:", res.orderId);
  const fill = await execApi.waitFill(res.orderId!, 6_000);
  console.log("Fill:", fill);

  const balsAfter = await balances.fetchAll(address);
  console.log("Balances after:", balsAfter.filter(b => [base.id, quote.id].includes(b.tokenId)));
}

main().catch((e) => { console.error(e); process.exit(1); });
