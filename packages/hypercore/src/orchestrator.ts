import { CORE_STABLE_SET, CORE_STABLES } from "./stables.js";
import { getQuotesForBase, hasDirectStableEdge, ITokenRegistry } from "./registryHelpers.js";
import { planBuyBase, planSellBase, IMarketData } from "./simulate.js";

export interface BalanceEntry {
  free: bigint;
  decimals: number;
}

export interface IBalanceSvc {
  fetchAll(user: string): Promise<Map<string, BalanceEntry>>; // symbol -> balance
}

export interface OrderPlaceResult {
  ok: boolean;
  orderId?: string;
  err?: string;
}

export interface FillResultHelper {
  filledSz: number;
  avgPx: number;
  ts: number | bigint | string | null;
}

export interface IOrderSvc {
  placeLimitIOC(params: {
    assetId: number;
    isBuy: boolean;
    limitPx: number;
    sz: number;
    szDecimals: number;
    tif: "IOC" | "GTC";
  }): Promise<OrderPlaceResult>;
  waitFill(orderId: string, timeoutMs?: number): Promise<FillResultHelper | null>;
  cancel?(assetId: number, orderId: string): Promise<void>;
}

export interface AcquireOpts {
  preferredStables?: readonly string[]; // order of preference for quotes
  minUsd?: number; // minimum notional
  driftBps?: number; // max allowed mid drift for hop2
  fillTimeoutMs?: number; // per-hop wait timeout
  aggressionBpsHop1?: number; // +bps for buy, -bps for sell
  aggressionBpsHop2?: number;
}

export interface EnvDeps {
  user: string;
  registry: ITokenRegistry;
  market: IMarketData;
  balances: IBalanceSvc;
  orders: IOrderSvc;
  log?: (s: string) => void;
}

/** Utility: read free balance (human) */
function freeHuman(bals: Map<string, BalanceEntry>, sym: string): number {
  const b = bals.get(sym);
  if (!b) return 0;
  return Number(b.free) / 10 ** b.decimals;
}

function applyAgg(px: number, bps: number, isBuy: boolean) {
  const f = isBuy ? 1 + bps / 10_000 : 1 - bps / 10_000;
  return px * f;
}

const SLIPPAGE_PCT = Number(process.env.MARKETABLE_EPS || "0.0005"); // 5 bps default
const GTC_FALLBACK = process.env.GTC_FALLBACK !== "false"; // Enable GTC fallback by default

/**
 * Place order with IOC→GTC fallback for illiquid pairs.
 * 1. Try IOC first (fastest path for liquid pairs)
 * 2. If IOC fails due to no liquidity, place GTC order
 * 3. Wait for fill with timeout
 * 4. Cancel unfilled portion after timeout
 */
async function placeOrderWithFallback(
  deps: EnvDeps,
  params: {
    assetId: number;
    isBuy: boolean;
    limitPx: number;
    sz: number;
    szDecimals: number;
  },
  fillTimeoutMs: number,
  log: (s: string) => void
): Promise<{ ok: true; fill: FillResultHelper } | { ok: false; error: string; detail?: string }> {
  // Try IOC first
  const iocRes = await deps.orders.placeLimitIOC({
    ...params,
    tif: "IOC"
  });

  // If IOC succeeded with fill, return immediately
  if (iocRes.ok && iocRes.orderId) {
    const immediateFill = (iocRes as any).immediateFill;
    if (immediateFill && immediateFill.filledSz > 0) {
      return { ok: true, fill: immediateFill };
    }
    
    // Wait for fill
    const fill = await deps.orders.waitFill(iocRes.orderId, fillTimeoutMs);
    if (fill && fill.filledSz > 0) {
      return { ok: true, fill };
    }
  }

  // IOC failed - check if due to no liquidity
  const isNoLiquidity = iocRes.err?.includes("could not immediately match") || 
                        iocRes.err?.includes("no resting orders") ||
                        iocRes.err?.includes("IOC");

  if (!isNoLiquidity || !GTC_FALLBACK) {
    return { ok: false, error: "IOC_REJECTED", detail: iocRes.err ?? "unknown" };
  }

  // Fallback to GTC for illiquid pairs
  log(`[order] IOC failed (no liquidity), trying GTC fallback...`);
  
  const gtcRes = await deps.orders.placeLimitIOC({
    ...params,
    tif: "GTC"
  });

  if (!gtcRes.ok || !gtcRes.orderId) {
    return { ok: false, error: "GTC_REJECTED", detail: gtcRes.err ?? "unknown" };
  }

  // Wait for fill with timeout
  const startWait = Date.now();
  let fill: FillResultHelper | null = null;
  
  // Check for immediate fill first
  const immediateFill = (gtcRes as any).immediateFill;
  if (immediateFill && immediateFill.filledSz > 0) {
    fill = immediateFill;
  } else {
    // Poll for fill
    fill = await deps.orders.waitFill(gtcRes.orderId, fillTimeoutMs);
  }

  if (fill && fill.filledSz > 0) {
    log(`[order] GTC filled: ${fill.filledSz} @ ${fill.avgPx}`);
    return { ok: true, fill };
  }

  // Timeout - try to cancel unfilled order
  if (deps.orders.cancel) {
    try {
      await deps.orders.cancel(params.assetId, gtcRes.orderId);
      log(`[order] GTC order cancelled after timeout`);
    } catch (e: any) {
      log(`[order] GTC cancel failed: ${e.message}`);
    }
  }

  return { ok: false, error: "GTC_TIMEOUT", detail: `Order not filled within ${fillTimeoutMs}ms` };
}

/** BUY target BASE token with at most 2 hops; sources = any held stable */
export async function acquireBaseFast(
  deps: EnvDeps,
  targetBase: string,
  sizeBaseOrUsd: { kind: "base"; amount: number } | { kind: "usd"; usd: number },
  opts: AcquireOpts = {}
) {
  const log = deps.log ?? (() => {});
  const pref = opts.preferredStables ?? CORE_STABLES.slice();
  const minUsd = opts.minUsd ?? 10;
  const driftBps = opts.driftBps ?? 30;
  const fillTimeoutMs = opts.fillTimeoutMs ?? 5000;
  const ag1 = opts.aggressionBpsHop1 ?? 3;
  const ag2 = opts.aggressionBpsHop2 ?? 4;

  // 1) Fresh balances
  const bals = await deps.balances.fetchAll(deps.user);
  const heldStables = pref.filter((s) => freeHuman(bals, s) > 0);
  
  // Log balance info
  const balanceInfo: Record<string, number> = {};
  for (const s of pref) {
    const bal = freeHuman(bals, s);
    if (bal > 0) balanceInfo[s] = bal;
  }
  log(`[acquire] Balances: ${JSON.stringify(balanceInfo)}`);
  
  if (heldStables.length === 0) {
    return { error: "INSUFFICIENT_BALANCE", detail: `No stable balances found. Required: one of ${pref.join(", ")}` };
  }
  log(`[acquire] Held stables: ${heldStables.join(", ")}`);

  // 2) Quotes for target base
  const quotes = getQuotesForBase(deps.registry, targetBase);
  if (quotes.size === 0) return { error: "NO_ROUTE", detail: `no quotes for ${targetBase}` };
  log(`[acquire] Available quotes for ${targetBase}: ${[...quotes].join(", ")}`);

  // 3) Determine target base size
  // For USD sizing, assume 1:1 vs the final quote (conservative)
  // We'll size precisely using best ask later.
  let targetBaseSize: number;
  if (sizeBaseOrUsd.kind === "base") {
    targetBaseSize = sizeBaseOrUsd.amount;
  } else {
    // initial guess: buy using USDH if present, else first quote
    const q0 = quotes.has("USDH") ? "USDH" : [...quotes][0];
    const p0 = await deps.market.bestBidAsk({ base: targetBase, quote: q0 });
    targetBaseSize = sizeBaseOrUsd.usd / Math.max(p0.askPx, 1e-12);
  }

  if (!(targetBaseSize > 0)) return { error: "BAD_SIZE" };

  // 4) One-hop (quote held)
  const oneHopCandidates = heldStables.filter((q) => quotes.has(q));
  log(`[acquire] One-hop candidates: ${oneHopCandidates.length > 0 ? oneHopCandidates.join(", ") : "none"}`);

  if (oneHopCandidates.length > 0) {
    // Parallelize BBO lookups for all candidates
    const bboPromises = oneHopCandidates.map(async (q) => {
      try {
        const { askPx } = await deps.market.bestBidAsk({ base: targetBase, quote: q });
        return { q, askPx: isFinite(askPx) && askPx > 0 ? askPx : null };
      } catch {
        return { q, askPx: null };
      }
    });
    const bboResults = await Promise.all(bboPromises);
    
    // choose cheapest ask among candidates with sufficient balance
    let best: { q: string; ask: number } | null = null;
    for (const { q, askPx } of bboResults) {
      if (askPx === null) continue;
      
      // Check balance before considering this candidate
      const quoteBalance = freeHuman(bals, q);
      const requiredQuote = targetBaseSize * askPx;
      const usdNotional = CORE_STABLE_SET.has(q) ? quoteBalance : quoteBalance * askPx;
      
      // Skip if insufficient balance or notional
      if (usdNotional < minUsd || quoteBalance + 1e-12 < requiredQuote) {
        log(`[acquire] Skipping ${q}: need ${requiredQuote.toFixed(6)}, have ${quoteBalance.toFixed(6)}`);
        continue;
      }
      
      // Only consider if it has sufficient balance
      if (!best || askPx < best.ask) best = { q, ask: askPx };
    }

    if (best) {
    const pair = deps.registry.getPairBySymbols(targetBase, best.q);
      if (!pair) {
        // Fall through to two-hop
      } else {
    const baseMeta = deps.registry.getTokenBySymbol(targetBase);
        if (!baseMeta) {
          // Fall through to two-hop
        } else {
    const quoteBalance = freeHuman(bals, best.q);
    const requiredQuote = targetBaseSize * best.ask;
    log(`[acquire] 1-hop: need ${requiredQuote.toFixed(6)} ${best.q}, have ${quoteBalance.toFixed(6)} ${best.q}`);
    
    // Use marketable limit: ask * (1 + ε) for buys
    const lim = best.ask * (1 + SLIPPAGE_PCT);

    const orderResult = await placeOrderWithFallback(
      deps,
      {
      assetId: pair.assetId,
      isBuy: true,
      limitPx: lim,
      sz: targetBaseSize,
      szDecimals: baseMeta.szDecimals,
      },
      fillTimeoutMs,
      log
    );

    if (!orderResult.ok) {
      return { error: orderResult.error, detail: orderResult.detail, hop: 1 };
    }

    return {
      ok: true,
      hops: 1,
      fills: [{ pair: `${targetBase}/${best.q}`, side: "buy", base: orderResult.fill.filledSz, px: orderResult.fill.avgPx }]
    };
        }
      }
    }
    // If no one-hop candidate had sufficient balance, fall through to two-hop
    log(`[acquire] No one-hop candidate with sufficient balance, trying two-hop`);
  }

  // 5) Two-hop: choose final quote Q by cost, and a source S you hold with direct edge S↔Q
  type Candidate = { Q: string; ask: number };

  // Parallelize BBO lookups for all quotes
  const quoteBboPromises = Array.from(quotes).map(async (q) => {
    try {
      const { askPx } = await deps.market.bestBidAsk({ base: targetBase, quote: q });
      return { Q: q, ask: isFinite(askPx) && askPx > 0 ? askPx : null };
    } catch {
      return { Q: q, ask: null };
    }
  });
  const quoteBboResults = await Promise.all(quoteBboPromises);

  const Qcands: Candidate[] = [];
  for (const { Q, ask } of quoteBboResults) {
    if (ask !== null) Qcands.push({ Q, ask });
  }

  if (Qcands.length === 0) return { error: "BOOK_UNAVAILABLE", detail: "no asks for any quote" };

  // Rank final quotes by ask price and preference
  Qcands.sort((a, b) => {
    const pa = pref.indexOf(a.Q);
    const pb = pref.indexOf(b.Q);
    return a.ask === b.ask ? pa - pb : a.ask - b.ask;
  });

  log(`[acquire] Two-hop: evaluating ${Qcands.length} quote candidates`);

  for (const cand of Qcands) {
    const Q = cand.Q;

    // pick a source S you hold with direct stable edge
    const S = heldStables.find((s) => s === Q || hasDirectStableEdge(deps.registry, s, Q));

    if (!S) continue;

    // Plan Hop2 (final): buy base with Q
    const h2Plan = await planBuyBase(deps.market, targetBase, Q, targetBaseSize);
    if (!h2Plan.ok) continue;

    // If S==Q, we just do hop2
    if (S === Q) {
      const pair2 = deps.registry.getPairBySymbols(targetBase, Q);
      if (!pair2) continue;

      const baseMeta = deps.registry.getTokenBySymbol(targetBase);
      if (!baseMeta) continue;

      // Use marketable limit for hop 2
      const lim2 = h2Plan.vwap * (1 + SLIPPAGE_PCT);

      const orderResult2 = await placeOrderWithFallback(
        deps,
        {
        assetId: pair2.assetId,
        isBuy: true,
        limitPx: lim2,
        sz: targetBaseSize,
        szDecimals: baseMeta.szDecimals,
        },
        fillTimeoutMs,
        log
      );

      if (!orderResult2.ok) {
        return { error: orderResult2.error, hop: 2, detail: orderResult2.detail };
      }

      return {
        ok: true,
        hops: 1,
        fills: [{ pair: `${targetBase}/${Q}`, side: "buy", base: orderResult2.fill.filledSz, px: orderResult2.fill.avgPx }]
      };
    }

    // Plan Hop1: convert S -> Q (direction depends on orientation)
    const pair1 = deps.registry.getPairBySymbols(S, Q) || deps.registry.getPairBySymbols(Q, S);
    if (!pair1) continue;

    // determine orientation and size for Hop1
    const needQ = h2Plan.quoteRequired;

    let h1Res: any;
    let h1SideBuyBase: boolean;
    let h1Base: string;
    let h1Quote: string;
    let h1Sz: number;
    let h1Vwap: number;

    if (pair1.base === S && pair1.quote === Q) {
      // SELL S on bids to receive Q
      // Need to sell enough S to get needQ of Q
      const bba = await deps.market.bestBidAsk({ base: S, quote: Q });
      const sNeeded = needQ / Math.max(bba.bidPx, 1e-12);
      const p = await planSellBase(deps.market, S, Q, sNeeded);
      if (!p.ok) continue;
      h1SideBuyBase = false;
      h1Base = S;
      h1Quote = Q;
      h1Sz = sNeeded;
      h1Vwap = p.vwap;
    } else {
      // pair is Q/S → BUY Q on asks paying S
      const p = await planBuyBase(deps.market, Q, S, /*baseSize=*/ needQ);
      if (!p.ok) continue;
      h1SideBuyBase = true;
      h1Base = Q;
      h1Quote = S;
      h1Sz = needQ; // base=Q, so size is amount of Q we want
      h1Vwap = p.vwap;
    }

    // Balance check
    const haveS = freeHuman(bals, S);

    // approximate S spend; for SELL S path h1Sz is base S; for BUY Q path we need S spend ~ quoteRequired
    const approxSpendS =
      pair1.base === S ? h1Sz : (await deps.market.bestBidAsk({ base: Q, quote: S })).askPx * needQ;

    log(`[acquire] 2-hop candidate: S=${S}, Q=${Q}, haveS=${haveS.toFixed(6)}, needS≈${approxSpendS.toFixed(6)}`);

    // For minimum notional check: if source S is a stablecoin, USD value ≈ balance
    // Otherwise, use a conservative estimate (S price in USD would be needed for accuracy)
    const sUsdNotional = CORE_STABLE_SET.has(S) ? haveS : haveS * Math.max(cand.ask, 1);
    if (sUsdNotional < minUsd) {
      log(`[acquire] Rejected: insufficient notional (have ${haveS.toFixed(6)} ${S}, USD notional ≈ $${sUsdNotional.toFixed(2)} < $${minUsd})`);
      continue; // enforce min notional
    }
    if (haveS + 1e-12 < approxSpendS) {
      log(`[acquire] Rejected: insufficient balance (need ${approxSpendS.toFixed(6)} ${S}, have ${haveS.toFixed(6)} ${S})`);
      continue;
    }

    // Execute Hop1
    // Use h1Base and h1Quote which we've already determined
    const pairSym1 = `${h1Base}/${h1Quote}`;
    const baseMeta1 = deps.registry.getTokenBySymbol(h1Base);
    if (!baseMeta1) continue;

    // Use marketable limit for hop 1
    const lim1 = h1SideBuyBase ? h1Vwap * (1 + SLIPPAGE_PCT) : h1Vwap * (1 - SLIPPAGE_PCT);

    const orderResult1 = await placeOrderWithFallback(
      deps,
      {
      assetId: pair1.assetId,
      isBuy: h1SideBuyBase,
      limitPx: lim1,
      sz: h1Sz,
      szDecimals: baseMeta1.szDecimals,
      },
      fillTimeoutMs,
      log
    );

    if (!orderResult1.ok) {
      return { error: orderResult1.error, hop: 1, detail: orderResult1.detail };
    }
    const fill1 = orderResult1.fill;

    // Infer Q received
    const qReceived = h1SideBuyBase
      ? fill1.filledSz /* base=Q */
      : fill1.filledSz * h1Vwap; // rough; can refine via balances

    // Staleness check before Hop2
    const latest = await deps.market.bestBidAsk({ base: targetBase, quote: Q });
    const drift = (Math.abs(latest.midPx - h2Plan.mid) / Math.max(h2Plan.mid, 1e-12)) * 1e4;
    if (drift > driftBps) return { error: "STALENESS", hop: 2, driftBps: Math.round(drift) };

    // Execute Hop2 with qReceived
    const pair2 = deps.registry.getPairBySymbols(targetBase, Q);
    if (!pair2) continue;

    const baseMeta2 = deps.registry.getTokenBySymbol(targetBase);
    if (!baseMeta2) continue;

    // Use marketable limit for hop 2
    const lim2 = latest.askPx * (1 + SLIPPAGE_PCT);
    const baseTarget2 = Math.min(targetBaseSize, qReceived / Math.max(latest.askPx, 1e-12));

    const orderResult2 = await placeOrderWithFallback(
      deps,
      {
      assetId: pair2.assetId,
      isBuy: true,
      limitPx: lim2,
      sz: baseTarget2,
      szDecimals: baseMeta2.szDecimals,
      },
      fillTimeoutMs,
      log
    );

    if (!orderResult2.ok) {
      return { error: orderResult2.error, hop: 2, detail: orderResult2.detail };
    }

    return {
      ok: true,
      hops: 2,
      fills: [
        { pair: pairSym1, side: h1SideBuyBase ? "buy" : "sell", base: fill1.filledSz, px: fill1.avgPx },
        { pair: `${targetBase}/${Q}`, side: "buy", base: orderResult2.fill.filledSz, px: orderResult2.fill.avgPx }
      ]
    };
  }

  // Final error: no valid route found
  const availablePairs: string[] = [];
  for (const s of heldStables) {
    for (const q of quotes) {
      if (hasDirectStableEdge(deps.registry, s, q)) {
        availablePairs.push(`${s}↔${q}`);
      }
    }
  }
  
  if (availablePairs.length === 0) {
    return {
      error: "NO_ROUTE",
      detail: `No direct stable edges found. Held: ${heldStables.join(", ")}, Quotes for ${targetBase}: ${[...quotes].join(", ")}`
    };
  }
  
  // If we have pairs but all failed balance checks
  return {
    error: "INSUFFICIENT_BALANCE",
    detail: `Insufficient balance for any route. Held stables: ${heldStables.join(", ")}, Required routes: ${availablePairs.join(", ")}`
  };
}

/** SELL base into the best-paying stable in one hop (optional 2nd hop to normalize) */
export async function sellBaseToStableFast(
  deps: EnvDeps,
  base: string,
  baseSize: number,
  opts: AcquireOpts = {}
) {
  const log = deps.log ?? (() => {});
  const pref = opts.preferredStables ?? CORE_STABLES.slice();
  const fillTimeoutMs = opts.fillTimeoutMs ?? 5000;
  const ag = opts.aggressionBpsHop1 ?? 1;

  const quotes = getQuotesForBase(deps.registry, base);
  const stables = [...quotes].filter((q) => CORE_STABLE_SET.has(q));

  if (stables.length === 0) return { error: "NO_ROUTE", detail: `no stable quote for ${base}` };

  // choose highest bid
  let best: { q: string; bid: number; ask: number } | null = null;
  for (const q of stables) {
    const { bidPx, askPx } = await deps.market.bestBidAsk({ base, quote: q });
    if (!isFinite(bidPx) || bidPx <= 0) continue;
    if (!best || bidPx > best.bid) best = { q, bid: bidPx, ask: askPx };
  }

  if (!best) return { error: "BOOK_UNAVAILABLE" };

  const pair = deps.registry.getPairBySymbols(base, best.q);
  if (!pair) return { error: "PAIR_MISSING", detail: `${base}/${best.q}` };

  const baseMeta = deps.registry.getTokenBySymbol(base);
  if (!baseMeta) return { error: "TOKEN_MISSING", detail: base };

    // Use marketable limit: bid * (1 - ε) for sells
  // For illiquid pairs, we may need to be more aggressive
  const spread = (best.ask - best.bid) / best.bid;
  const isIlliquid = spread > 0.003; // >0.3% spread = illiquid
  
  // For illiquid pairs, place at mid-price to increase fill probability
  const lim = isIlliquid 
    ? (best.bid + best.ask) / 2 * (1 - SLIPPAGE_PCT)  // Mid-price for illiquid
    : best.bid * (1 - SLIPPAGE_PCT);                   // Best bid for liquid
  
  if (isIlliquid) {
    log(`[sell] Illiquid pair detected (spread=${(spread * 100).toFixed(2)}%), using mid-price ${lim.toFixed(6)}`);
  }

  const orderResult = await placeOrderWithFallback(
    deps,
    {
    assetId: pair.assetId,
    isBuy: false,
    limitPx: lim,
    sz: baseSize,
    szDecimals: baseMeta.szDecimals,
    },
    fillTimeoutMs,
    log
  );

  if (!orderResult.ok) {
    return { error: orderResult.error, detail: orderResult.detail };
  }

  return {
    ok: true,
    hops: 1,
    fills: [{ pair: `${base}/${best.q}`, side: "sell", base: orderResult.fill.filledSz, px: orderResult.fill.avgPx }]
  };
}
