import { CoreHttp } from "./http.js";
import type { BestBidAsk, CorePairIds } from "./types.js";
import { parseBestBidAsk } from "./utils.js";

export class MarketDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketDataError";
  }
}

export class MarketData {
  private midsCache = new Map<string, { mid: number; ts: number }>();

  constructor(private http: CoreHttp) {}

  private key(p: CorePairIds) { return `${p.baseId}-${p.quoteId}`; }

  async bestBidAsk(p: CorePairIds): Promise<BestBidAsk> {
    // For spot markets, use pair index format: @{index}
    // If pairIndex is provided, use it; otherwise try to use baseId as index
    const pairIndex = p.pairIndex ?? p.baseId;
    const coin = `@${pairIndex}`;
    
    // Try L2 first
    try {
      const l2 = await this.http.info<any>({ 
        type: "l2Book", 
        coin
      });
      
      const parsed = parseBestBidAsk(l2);
      if (parsed) {
        // Cache for 1-2s
        const key = this.key(p);
        this.midsCache.set(key, { mid: parsed.midPx, ts: parsed.ts });
        return parsed;
      }
    } catch (e) {
      // Fall through to allMids
    }

    // Fallback: allMids (returns object with asset keys and mid prices)
    try {
      const all = await this.http.info<any>({ type: "allMids" });
      // allMids returns: { "@0": "price", "@1": "price", ... }
      const mid = all?.[coin] ?? all?.[`@${pairIndex}`];
      const midPx = mid ? Number(mid) : NaN;
      
      if (!Number.isFinite(midPx) || midPx <= 0) {
        throw new MarketDataError(`Failed to get market data for pair ${p.baseId}-${p.quoteId} (coin: ${coin})`);
      }
      // Fallback spread: ±0.1% as per user spec
      const spread = midPx * 0.001; // 0.1% = 10 bps
      // Cache the mid
      const key = this.key(p);
      this.midsCache.set(key, { mid: midPx, ts: Date.now() });
      return { bidPx: midPx - spread, askPx: midPx + spread, midPx, ts: Date.now() };
    } catch (e) {
      if (e instanceof MarketDataError) throw e;
      throw new MarketDataError(`Failed to fetch market data: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}
