import { CoreHttp } from "./http.js";
import type { BestBidAsk, CorePairIds, WsAllMidsMessage, WsL2BookMessage } from "./types.js";
import { parseBestBidAsk } from "./utils.js";
import type { CoreWebSocket } from "./ws.js";
import type { DaemonClient } from "./daemonClient.js";

export class MarketDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MarketDataError";
  }
}

export class MarketData {
  private midsCache = new Map<string, { mid: number; ts: number }>();
  private allMidsCache = new Map<string, number>(); // Map<coinId, midPrice>
  private l2BookCache = new Map<string, unknown>(); // Map<coinId, l2Book data>
  private allMidsSubscribed = false;

  constructor(private http: CoreHttp, private ws?: CoreWebSocket, private daemon?: DaemonClient) {
    if (this.ws) {
      this.setupWebSocket();
    }
  }

  private setupWebSocket(): void {
    if (!this.ws) return;

    // Subscribe to allMids (single subscription for all pairs)
    if (!this.allMidsSubscribed) {
      this.ws.subscribe({ type: "allMids" });
      this.allMidsSubscribed = true;
    }

    // Handle messages
    this.ws.onMessage((message) => {
      if (message.channel === "allMids" && message.data) {
        this.handleAllMidsUpdate(message as WsAllMidsMessage);
      } else if (message.channel === "l2Book" && message.data) {
        this.handleL2BookUpdate(message as WsL2BookMessage);
      }
    });

    // Connect if not already connected
    if (!this.ws.connected) {
      this.ws.connect().catch((err) => {
        console.error("[MarketData] WebSocket connect failed:", err);
      });
    }
  }

  private handleAllMidsUpdate(message: WsAllMidsMessage): void {
    const data = message.data;
    if (typeof data === "object" && data !== null) {
      for (const [coinId, priceStr] of Object.entries(data)) {
        const price = Number(priceStr);
        if (Number.isFinite(price) && price > 0) {
          this.allMidsCache.set(coinId, price);
        }
      }
    }
  }

  private handleL2BookUpdate(message: WsL2BookMessage): void {
    const data = message.data;
    if (data && typeof data === "object" && "coin" in data) {
      const coinId = String(data.coin);
      this.l2BookCache.set(coinId, data);
    }
  }

  subscribeL2Book(coinId: string): void {
    if (!this.ws) return;
    this.ws.subscribe({ type: "l2Book", coin: coinId });
    if (!this.ws.connected) {
      this.ws.connect().catch((err) => {
        console.error("[MarketData] WebSocket connect failed:", err);
      });
    }
  }

  unsubscribeL2Book(coinId: string): void {
    if (!this.ws) return;
    this.ws.unsubscribe({ type: "l2Book", coin: coinId });
    this.l2BookCache.delete(coinId);
  }

  private key(p: CorePairIds) { return `${p.baseId}-${p.quoteId}`; }

  async bestBidAsk(p: CorePairIds): Promise<BestBidAsk> {
    // For spot markets, use pair index format: @{index}
    // If pairIndex is provided, use it; otherwise try to use baseId as index
    const pairIndex = p.pairIndex ?? p.baseId;
    const coinId = `@${pairIndex}`;
    
    // Try daemon first
    if (this.daemon && this.daemon.isConnected) {
      try {
        const result = await this.daemon.call("getBestBidAsk", { coinId });
        if (result) {
          return {
            bidPx: result.bidPx,
            askPx: result.askPx,
            midPx: result.midPx,
            ts: Date.now()
          };
        }
      } catch (e) {
        // Fall through to cache/HTTP
        if (process.env.LOG_LEVEL === "debug") {
          console.warn("[MarketData] Daemon getBestBidAsk failed, falling back:", e);
        }
      }
    }
    
    // Try L2Book cache first (if subscribed)
    const l2BookData = this.l2BookCache.get(coinId);
    if (l2BookData) {
      const parsed = parseBestBidAsk(l2BookData);
      if (parsed) {
        const key = this.key(p);
        this.midsCache.set(key, { mid: parsed.midPx, ts: parsed.ts });
        return parsed;
      }
    }

    // Try allMids cache
    const midPrice = this.allMidsCache.get(coinId);
    if (midPrice !== undefined && Number.isFinite(midPrice) && midPrice > 0) {
      const spread = midPrice * 0.001; // 0.1% = 10 bps
      const key = this.key(p);
      this.midsCache.set(key, { mid: midPrice, ts: Date.now() });
      return { bidPx: midPrice - spread, askPx: midPrice + spread, midPx: midPrice, ts: Date.now() };
    }

    // Fallback to HTTP: Try L2 first
    try {
      const l2 = await this.http.info<any>({ 
        type: "l2Book", 
        coin: coinId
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
      const mid = all?.[coinId] ?? all?.[`@${pairIndex}`];
      const midPx = mid ? Number(mid) : NaN;
      
      if (!Number.isFinite(midPx) || midPx <= 0) {
        throw new MarketDataError(`Failed to get market data for pair ${p.baseId}-${p.quoteId} (coin: ${coinId})`);
      }
      // Fallback spread: ±0.1% as per user spec
      const spread = midPx * 0.001; // 0.1% = 10 bps
      // Cache the mid
      const key = this.key(p);
      this.midsCache.set(key, { mid: midPx, ts: Date.now() });
      // Update WebSocket cache if available
      if (this.ws) {
        this.allMidsCache.set(coinId, midPx);
      }
      return { bidPx: midPx - spread, askPx: midPx + spread, midPx, ts: Date.now() };
    } catch (e) {
      if (e instanceof MarketDataError) throw e;
      throw new MarketDataError(`Failed to fetch market data: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /**
   * Get best bid/ask by symbol pair (with daemon fallback).
   * This method handles the routing logic: tries daemon first, then falls back to HTTP.
   */
  async bestBidAskBySymbols(
    base: string,
    quote: string,
    registry: { requirePairBySymbols: (base: string, quote: string) => { baseId: number; quoteId: number; pairIndex: number } }
  ): Promise<{ bidPx: number; askPx: number; midPx: number }> {
    // Try daemon first if available
    if (this.daemon && this.daemon.isConnected) {
      try {
        const bbo = await this.daemon.getBBOForPair(base, quote);
        if (bbo) {
          return { bidPx: bbo.bid, askPx: bbo.ask, midPx: (bbo.bid + bbo.ask) / 2 };
        }
      } catch (e) {
        // Fall through to HTTP path
        if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
          console.log(JSON.stringify({ event: "bbo_lookup_error", pair: `${base}/${quote}`, error: String(e) }));
        }
      }
    }

    // Fall back to HTTP path
    const pairMeta = registry.requirePairBySymbols(base, quote);
    const bba = await this.bestBidAsk({
      baseId: pairMeta.baseId,
      quoteId: pairMeta.quoteId,
      pairIndex: pairMeta.pairIndex
    });
    return { bidPx: bba.bidPx, askPx: bba.askPx, midPx: bba.midPx };
  }
}
