export interface BestBidAskHelper {
  bidPx: number;
  askPx: number;
  midPx: number;
}

export interface IMarketData {
  bestBidAsk(pair: { base: string; quote: string }): Promise<BestBidAskHelper>;
}

export type BuyBasePlan =
  | { ok: true; quoteRequired: number; vwap: number; mid: number }
  | { ok: false; reason: string };

export type SellBasePlan =
  | { ok: true; quoteOut: number; vwap: number; mid: number; baseSize?: number }
  | { ok: false; reason: string };

/** BUY base with quote using current best ask; fast path for small IOC */
export async function planBuyBase(
  mkt: IMarketData,
  base: string,
  quote: string,
  baseSize: number
): Promise<BuyBasePlan> {
  if (!(baseSize > 0)) return { ok: false, reason: "size<=0" };
  const { askPx, midPx } = await mkt.bestBidAsk({ base, quote });
  if (!isFinite(askPx) || askPx <= 0) return { ok: false, reason: "no_ask" };
  return { ok: true, quoteRequired: baseSize * askPx, vwap: askPx, mid: midPx };
}

/** SELL base for quote using current best bid; fast path for small IOC */
export async function planSellBase(
  mkt: IMarketData,
  base: string,
  quote: string,
  baseSize: number
): Promise<SellBasePlan> {
  if (!(baseSize > 0)) return { ok: false, reason: "size<=0" };
  const { bidPx, midPx } = await mkt.bestBidAsk({ base, quote });
  if (!isFinite(bidPx) || bidPx <= 0) return { ok: false, reason: "no_bid" };
  return { ok: true, quoteOut: baseSize * bidPx, vwap: bidPx, mid: midPx, baseSize };
}
