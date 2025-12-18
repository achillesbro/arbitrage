import { makeWs, log, CoreHttp, endpoints } from "@arb/hypercore";
import WebSocket from "ws";
import { Client as UndiciClient } from "undici";

type AggFill = { orderId: number; filledSz: number; avgPx: number; lastPx: number; done?: boolean };

// Back-compat alias: older code paths used FillAgg; keep it as AggFill.
type FillAgg = AggFill;

type PlaceOrderResult = { orderId: number | null; status: any; t_ack: number; path: "ws" | "http" | "ws->http" };

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

const now = () => Date.now();

/** Parse decimal string like "5.0" to scaled bigint */
function parseDecimalToBigInt(value: string | number, decimals: number): bigint {
  const str = String(value);
  const [intPart, decPart = ""] = str.split(".");
  const paddedDec = decPart.padEnd(decimals, "0").slice(0, decimals);
  const combined = intPart + paddedDec;
  return BigInt(combined.replace(/^0+/, "") || "0");
}

type SpotToken = { tokenId: number; symbol: string; decimals: number };

type SpotPair = { coin: string; base: string; quote: string; pairIndex: number };

type BBO = { bid: number; ask: number; ts: number };

class LruSet<T> {
  constructor(private cap: number, private set = new Map<T, number>()) {}
  touch(k: T) {
    const n = Date.now();
    this.set.set(k, n);
    if (this.set.size > this.cap) {
      let e: [T, number] | null = null;
      for (const ent of this.set) {
        if (!e || ent[1] < e[1]) e = ent;
      }
      if (e) this.set.delete(e[0]);
    }
  }
  entries() {
    return [...this.set.keys()];
  }
  has(k: T) {
    return this.set.has(k);
  }
  delete(k: T) {
    this.set.delete(k);
  }
}

export class DaemonState {
  private ws: WebSocket | null = null;
  private user: `0x${string}`;
  public connected = false;
  public lastError: string | null = null;
  private subsReady = false;
  private ipc: { unixSocketPath?: string; tcpPort?: number; token: string } | null = null;
  private messageHandlers: Array<(message: any) => void> = [];
  
  // Caches
  private mids = new Map<string, number>(); // coinId -> mid
  private fills = new Map<number, AggFill>(); // orderId -> agg
  private fillWaiters = new Map<number, Set<(v: AggFill) => void>>();
  private balances = new Map<string, Map<number, bigint>>(); // user -> tokenId -> total

  // Meta
  private metaReady = false;
  private rawSpotMeta: any = null; // Store raw spotMeta for registry
  private tokensBySymbol = new Map<string, SpotToken>();
  private tokenById = new Map<number, SpotToken>();
  private tokensByIndex = new Map<number, SpotToken>(); // Lookup by index for balance messages
  private pairIndexBySymbols = new Map<string, number>(); // "BASE/QUOTE" -> pairIndex
  private coinByPairIndex = new Map<number, string>(); // 123 -> "@123"
  private http: CoreHttp;

  // POST correlation
  private postPending = new Map<number, { resolve: (v: PlaceOrderResult) => void; reject: (e: any) => void; t0: number }>();
  private postIdCtr = 1;
  private POST_ACK_TIMEOUT_MS = Number(process.env.POST_ACK_TIMEOUT_MS || "900");
  
  // Persistent HTTP client (fallback)
  private orderHttp?: UndiciClient;

  // Books (on-demand)
  private bbo = new Map<string, BBO>(); // coinId -> BBO
  private bookSubs = new Map<string, { ref: number; timer?: NodeJS.Timeout }>();
  
  // Spot transfer waiters (for EVM→Core bridge detection)
  private spotTransferWaiters = new Map<string, {
    token: string;
    minAmount: number;
    resolve: (result: { ok: boolean; amount: number; hash?: string }) => void;
    timeoutId: NodeJS.Timeout;
  }>();
  private bookLru = new LruSet<string>(64); // cap concurrent books
  private readonly BOOK_IDLE_MS = 45_000;

  constructor(user: `0x${string}`) {
    this.user = user.toLowerCase() as `0x${string}`;
    const { rest } = endpoints("mainnet");
    const infoUrl = `${rest}/info`;
    const exchangeUrl = `${rest}/exchange`;
    this.http = new CoreHttp(infoUrl, exchangeUrl);
    
    // Keep-alive HTTP/2 client for fallback (same origin as current HTTP submit)
    try {
      this.orderHttp = new UndiciClient("https://api.hyperliquid.xyz", {
        keepAliveTimeout: 60_000,
        keepAliveMaxTimeout: 60_000,
        pipelining: 1
      });
    } catch {}
  }

  setIpcInfo(ipc: { unixSocketPath?: string; tcpPort?: number; token: string }) {
    this.ipc = ipc;
  }

  async start(): Promise<void> {
    // Start reconnect loop in background (never throws)
    this.loopConnect().catch((e) => {
      log.error({ err: e }, "loopConnect_unexpected_error");
    });
  }


  private async loopConnect(): Promise<void> {
    let backoff = 1000;
    
    while (true) {
      try {
        await this.connectOnce();
        this.connected = true;
        this.lastError = null;
        log.info({ user: this.user }, "ws_connected");
        
        // Wait until socket closes
        await new Promise<void>((res) => {
          if (!this.ws) {
            res();
            return;
          }
          const onClose = () => {
            this.ws?.removeListener("close", onClose);
            res();
          };
          this.ws.once("close", onClose);
        });
        
        this.connected = false;
        this.lastError = "socket_closed";
        log.warn({ user: this.user }, "ws_closed_reconnecting");
      } catch (e: any) {
        this.connected = false;
        this.lastError = e?.message ?? String(e);
        const codeish = (e && (e.code || e.errno || e.syscall)) || undefined;
        const proxyUsed = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
        log.warn({
          event: "ws_connect_failed",
          code: codeish,
          lastError: this.lastError,
          backoff,
          proxy: proxyUsed,
        });
      }
      
      // Exponential backoff with jitter
      const jitter = Math.floor(Math.random() * 300);
      const delay = Math.min(backoff, 30000) + jitter;
      await new Promise((res) => setTimeout(res, delay));
      backoff = Math.min(backoff * 2, 30000);
    }
  }

  private async connectOnce(): Promise<void> {
    this.ws = makeWs("wss://api.hyperliquid.xyz/ws");

    await new Promise<void>((res, rej) => {
      const onOpen = () => {
        cleanup();
        res();
      };
      const onErr = (e: any) => {
        cleanup();
        rej(e);
      };
      const cleanup = () => {
        if (this.ws) {
          this.ws.removeListener("open", onOpen);
          this.ws.removeListener("error", onErr);
        }
      };
      if (this.ws) {
        this.ws.once("open", () => {
          // Subscribe immediately on open
          if (this.ws && this.ws.readyState === WebSocket.OPEN) {
            this.ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "allMids" } }));
            this.ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "userFills", user: this.user } }));
            this.ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "userNonFundingLedgerUpdates", user: this.user } }));
            log.info({ user: this.user }, "ws_subscriptions_sent");
            this.subsReady = true;
          }
          onOpen();
        });
        this.ws.once("error", onErr);
      }
    });

    // Load meta once if not ready
    if (!this.metaReady) {
      await this.loadSpotMeta();
    }

    // Route messages (set up before connect to catch early messages)
    if (this.ws) {
      let messageCount = 0;
      this.ws.on("message", (buf: Buffer) => {
      messageCount++;
      let msg: any;
      try {
        msg = JSON.parse(buf.toString());
      } catch {
        return;
      }
      // Log every 1000th message to confirm WS is active
      if (messageCount % 1000 === 0) {
        log.debug({ messageCount, channel: msg.channel }, "ws_heartbeat");
      }
      if (msg.channel === "allMids" && msg.data) {
        // allMids format: { mids: { "@107": "26.9975", "BTC": "90000.5", ... } }
        // or direct object: { "@107": "26.9975", ... }
        // or array: [{ coin: "@107", mid: "26.9975" }, ...]
        let midsObj: any = null;
        
        if (Array.isArray(msg.data)) {
          // Array format
          this.onMids(msg.data);
          return;
        } else if (msg.data.mids && typeof msg.data.mids === "object" && !Array.isArray(msg.data.mids)) {
          // Nested object format: { mids: { "@107": "26.9975", ... } }
          midsObj = msg.data.mids;
        } else if (typeof msg.data === "object" && msg.data !== null && !Array.isArray(msg.data)) {
          // Direct object format: { "@107": "26.9975", ... }
          midsObj = msg.data;
        }
        
        if (midsObj) {
          // Convert object to array format
          const entries = Object.entries(midsObj);
          const midsArr = entries.map(([coin, mid]) => ({ coin, mid }));
          this.onMids(midsArr);
        }
      }
      if (msg.channel === "userFills" && msg.data) {
        this.onFills(msg.data);
      }
      if (msg.channel === "post" && msg.data?.id != null) {
        const id = Number(msg.data.id);
        const pend = this.postPending.get(id);
        if (pend) {
          this.postPending.delete(id);
          const resp = msg.data.response;
          const st = resp?.statuses?.[0] ?? resp?.status ?? resp;
          const oid = Number(
            st?.resting?.oid ??
            st?.filled?.oid ??
            resp?.oid ??
            st?.oid ??
            NaN
          );
          const t_ack = now() - pend.t0;
          log.info({ id, t_ack, oid: Number.isFinite(oid) ? oid : null }, "ws_post_response");
          pend.resolve({ orderId: Number.isFinite(oid) ? oid : null, status: st, t_ack, path: "ws" });
        } else {
          log.warn({ id }, "ws_post_response_no_pending");
        }
      }
      if (msg.channel === "spotClearinghouseState" && msg.data) {
        log.info({ user: msg.data?.user, balanceCount: msg.data?.balances?.length }, "spotClearinghouseState_received");
        this.onBalances(msg.data);
      }
      // Log subscription confirmations
      if (msg.channel === "subscriptionResponse") {
        log.info({ method: msg.data?.method, subscription: msg.data?.subscription }, "ws_subscription_response");
      }
      // Handle userNonFundingLedgerUpdates for spotTransfer detection
      if (msg.channel === "userNonFundingLedgerUpdates" && msg.data) {
        this.onLedgerUpdate(msg.data);
      }
      if (msg.channel === "l2Book" && msg.data?.levels) {
        const coin = msg.data.coin ?? msg.data.id;
        const bids = msg.data.levels?.[0] ?? [];
        const asks = msg.data.levels?.[1] ?? [];
        const bestBid = bids.length ? Number(bids[0][0]) : NaN;
        const bestAsk = asks.length ? Number(asks[0][0]) : NaN;
        if (Number.isFinite(bestBid) && Number.isFinite(bestAsk)) {
          this.bbo.set(String(coin), { bid: bestBid, ask: bestAsk, ts: Date.now() });
          this.touchBook(String(coin));
        }
      }
      });

      // Optional: attach a generic error logger so future errors are visible.
      this.ws.on("error", (e: any) => {
      const code = (e && (e.code || e.errno)) || undefined;
      const msg = (e && (e.message || String(e))) || "ws_error";
      // Avoid noisy stack logs; keep concise
      const proxyUsed = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
      log.warn({ event: "ws_runtime_error", code, msg, proxy: proxyUsed });
      });
    }
  }

  health(): { connected: boolean; lastError: string | null; subsReady: boolean; unixSocketPath?: string; tcpPort?: number } {
    return {
      connected: this.connected,
      lastError: this.lastError,
      subsReady: this.subsReady,
      unixSocketPath: this.ipc?.unixSocketPath,
      tcpPort: this.ipc?.tcpPort,
    };
  }

  // ---- handlers
  private onMids(midsArr: any[]) {
    for (const m of midsArr) {
      const coin = m.coin ?? m.id ?? m.symbol;
      if (!coin) continue;
      const mid = Number(m.mid ?? m.px ?? m.price);
      if (!Number.isFinite(mid)) continue;
      this.mids.set(String(coin), mid);
    }
  }

  private onFills(data: any) {
    const arr = data.isSnapshot ? (data.fills ?? []).slice(-200) : data.fills ?? [];
    for (const f of arr) {
      const oid = Number(f.oid);
      if (!oid || !Number.isFinite(oid)) continue;
      const sz = Number(f.sz);
      const px = Number(f.px);
      const prev = this.fills.get(oid);
      const newSz = (prev?.filledSz ?? 0) + (Number.isFinite(sz) ? sz : 0);
      const avgPx = (prev ? prev.avgPx * prev.filledSz : 0) + (Number.isFinite(px) ? px * sz : 0);
      const denom = newSz || 1;
      const agg: AggFill = {
        orderId: oid,
        filledSz: newSz,
        avgPx: avgPx / denom,
        lastPx: px,
        done: true, // mark done for now
      };
      this.fills.set(oid, agg);
      const waiters = this.fillWaiters.get(oid);
      if (waiters) {
        for (const r of waiters) r(agg);
        this.fillWaiters.delete(oid);
      }
    }
  }

  private onBalances(data: any) {
    const u = (data.user ?? "").toLowerCase();
    if (!u) return;
    const map = new Map<number, bigint>();
    for (const b of data.balances ?? []) {
      const tokenId = Number(b.tokenId ?? b.token);
      const decimals = this.getDecimals(tokenId) ?? 6;
      const total = parseDecimalToBigInt(b.total ?? "0", decimals);
      map.set(tokenId, total);
    }
    this.balances.set(u, map);
  }

  /** Handle userNonFundingLedgerUpdates for real-time spotTransfer detection */
  private onLedgerUpdate(data: any) {
    // Data format: { user: "...", nonFundingLedgerUpdates: [...] }
    const updates = data?.nonFundingLedgerUpdates ?? [];
    
    for (const update of updates) {
      const delta = update.delta;
      if (!delta) continue;
      
      // Only care about spotTransfer type
      if (delta.type !== "spotTransfer") continue;
      
      // WsSpotTransfer: { type, token, amount, usdcValue, user, destination, fee }
      const token = delta.token as string;
      const amount = Number(delta.amount ?? 0);
      const destination = (delta.destination ?? "").toLowerCase();
      const hash = update.hash;
      
      log.info({ type: delta.type, token, amount, destination, hash }, "spotTransfer_received");
      
      // Check if we have a waiter for this transfer
      // Key format: "token:recipient" (we're the recipient for EVM→Core)
      const waiterKey = `${token}:${destination}`;
      const waiter = this.spotTransferWaiters.get(waiterKey);
      
      if (waiter) {
        // Use tolerance for decimal truncation (API may truncate to 8 decimals)
        // Accept if amount is within 0.01% (1 bps) of minAmount
        const tolerance = waiter.minAmount * 0.0001;
        const isMatch = amount >= waiter.minAmount - tolerance;
        
        log.info({ token, amount, minAmount: waiter.minAmount, tolerance, isMatch, hash }, "spotTransfer_check");
        
        if (isMatch) {
        clearTimeout(waiter.timeoutId);
        this.spotTransferWaiters.delete(waiterKey);
        log.info({ token, amount, minAmount: waiter.minAmount, hash }, "spotTransfer_matched");
        waiter.resolve({ ok: true, amount, hash });
        }
      }
    }
  }

  private async loadSpotMeta() {
    try {
      const meta = await this.http.info<any>({ type: "spotMeta" });
      this.rawSpotMeta = meta; // Store raw data for registry
      const pairsData = meta?.universe ?? [];
      const tokensData = meta?.tokens ?? [];

      // Build token metadata
      const tokenMetadata = new Map<number, { symbol: string; decimals: number; tokenId?: number }>();
      for (const token of tokensData) {
        const index = Number(token.index ?? 0);
        const tokenId = token.tokenId !== undefined ? Number(token.tokenId) : index;
        const symbol = String(token.name ?? "");
        const decimals = Number(token.szDecimals ?? 6);
        tokenMetadata.set(index, { symbol, decimals, tokenId });
        if (symbol) {
          const t: SpotToken = { tokenId: index, symbol, decimals }; // Use index as tokenId for lookups
          this.tokensBySymbol.set(symbol, t);
          this.tokensByIndex.set(index, t); // Store by index for balance lookups
          this.tokenById.set(tokenId, t); // Also store by parsed tokenId if needed elsewhere
        }
      }

      // Build pair metadata
      for (const pair of pairsData) {
        const tokens = pair.tokens ?? [];
        const baseId = Number(tokens[0] ?? 0);
        const quoteId = Number(tokens[1] ?? 0);
        const pairName = String(pair.name ?? "");
        const pairIndex = Number(pair.index ?? pairsData.indexOf(pair));

        const baseMeta = tokenMetadata.get(baseId);
        const quoteMeta = tokenMetadata.get(quoteId);

        if (baseMeta && quoteMeta) {
          const key = `${baseMeta.symbol}/${quoteMeta.symbol}`;
          const coin = `@${pairIndex}`;
          this.pairIndexBySymbols.set(key, pairIndex);
          this.coinByPairIndex.set(pairIndex, coin);
        }
      }

      this.metaReady = true;
      const kntq = this.tokensByIndex.get(124);
      log.info({ tokens: this.tokensBySymbol.size, pairs: this.pairIndexBySymbols.size, kntqTest: kntq ? { symbol: kntq.symbol, decimals: kntq.decimals } : null }, "spotMeta_loaded");
    } catch (e: any) {
      log.error({ err: e }, "spotMeta_load_failed");
      throw new Error("spotMeta_load_failed");
    }
  }

  // Meta helpers
  metaInfo() {
    return {
      ready: this.metaReady,
      tokens: this.tokensBySymbol.size,
      pairs: this.pairIndexBySymbols.size,
      updatedAt: Date.now(),
    };
  }

  getSpotMeta(): any {
    return this.rawSpotMeta;
  }

  getTokenId(symbol: string) {
    const t = this.tokensBySymbol.get(symbol);
    return t ? t.tokenId : null;
  }

  getDecimals(tokenIndex: number) {
    const t = this.tokensByIndex.get(tokenIndex);
    return t ? t.decimals : null;
  }

  getPairIndex(base: string, quote: string) {
    return this.pairIndexBySymbols.get(`${base}/${quote}`) ?? null;
  }

  getCoinIdByPairIndex(pairIndex: number) {
    return this.coinByPairIndex.get(pairIndex) ?? null;
  }

  findTokens(q: string) {
    const s = q.toLowerCase();
    return [...this.tokensBySymbol.values()].filter((t) => t.symbol.toLowerCase().includes(s)).slice(0, 50);
  }

  // Dynamic books
  async ensureBook(coinId: string) {
    const sub = this.bookSubs.get(coinId);
    if (sub) {
      sub.ref++;
      this.touchBook(coinId);
      return;
    }

    // LRU cap
    if (!this.bookLru.has(coinId) && this.bookSubs.size >= 64) {
      // pick LRU victim
      for (const victim of this.bookLru.entries()) {
        await this.dropBook(victim);
        if (this.bookSubs.size < 64) break;
      }
    }

    // subscribe
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "l2Book", coin: coinId } }));
      this.bookSubs.set(coinId, { ref: 1 });
      this.bookLru.touch(coinId);
    }
  }

  private touchBook(coinId: string) {
    this.bookLru.touch(coinId);
    const sub = this.bookSubs.get(coinId);
    if (!sub) return;
    if (sub.timer) clearTimeout(sub.timer);
    sub.timer = setTimeout(() => this.dropBook(coinId), this.BOOK_IDLE_MS);
  }

  private async dropBook(coinId: string) {
    const sub = this.bookSubs.get(coinId);
    if (!sub) return;
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ method: "unsubscribe", subscription: { type: "l2Book", coin: coinId } }));
    }
    if (sub.timer) clearTimeout(sub.timer);
    this.bookSubs.delete(coinId);
    this.bbo.delete(coinId);
    this.bookLru.delete(coinId);
  }

  // Validate that payload is signed (daemon never signs)
  private ensureSignedPayload(sp: any): void {
    if (!sp || !sp.action || typeof sp.nonce !== "number" || !sp.signature) {
      throw new Error("unsigned_payload: expected { action, nonce, signature }");
    }
  }

  // Order placement via WS with HTTP fallback
  async placeOrderWS(signedPayload: any, mode: "auto" | "ws" | "http" = "auto"): Promise<PlaceOrderResult> {
    this.ensureSignedPayload(signedPayload);
    // WS primary
    if (this.ws?.readyState === 1 /* OPEN */ && mode !== "http") {
      const id = this.postIdCtr++;
      const t0 = now();
      const ack = new Promise<PlaceOrderResult>((resolve, reject) => {
        this.postPending.set(id, { resolve, reject, t0 });
        setTimeout(() => {
          if (this.postPending.delete(id)) {
            log.warn({ id, timeout: this.POST_ACK_TIMEOUT_MS }, "ws_post_timeout");
            reject(new Error("ws_post_timeout"));
          }
        }, this.POST_ACK_TIMEOUT_MS);
      });

      log.debug({ id, mode }, "ws_post_sending");
      this.ws.send(JSON.stringify({ method: "post", id, request: { type: "action", payload: signedPayload } }));

      try {
        const result = await ack;
        log.info({ id, t_ack: result.t_ack, path: result.path }, "ws_post_ack");
        return result;
      } catch (e: any) {
        log.warn({ id, error: e?.message, mode }, "ws_post_failed");
        if (mode === "ws") throw e;
        // fallthrough to HTTP
        const httpRes = await this.placeOrderHTTP(signedPayload);
        return { ...httpRes, path: "ws->http" };
      }
    }

    // HTTP only or WS not open
    if (mode === "ws") throw new Error("ws_not_open");
    log.debug({ mode, wsReady: this.ws?.readyState }, "using_http_fallback");
    return await this.placeOrderHTTP(signedPayload);
  }

  private async placeOrderHTTP(signedPayload: any): Promise<PlaceOrderResult> {
    this.ensureSignedPayload(signedPayload);
    if (!this.orderHttp) throw new Error("http_client_unavailable");
    const t0 = now();
    log.debug({ hasPayload: !!signedPayload }, "http_post_sending");
    const r = await this.orderHttp.request({
      method: "POST",
      path: "/exchange",
      headers: {
        "content-type": "application/json",
        "accept": "application/json",
        "accept-encoding": "identity"
      },
      body: JSON.stringify({
        action: signedPayload.action,
        nonce: signedPayload.nonce,
        signature: signedPayload.signature,
        vaultAddress: signedPayload.vaultAddress
      })
    });
    const text = await r.body.text();
    let resp: any = {};
    try {
      resp = JSON.parse(text);
    } catch {}
    const st = resp?.statuses?.[0] ?? resp?.status ?? resp;
    const oid = Number(
      st?.resting?.oid ??
      st?.filled?.oid ??
      resp?.oid ??
      st?.oid ??
      NaN
    );
    const t_ack = now() - t0;
    log.info({ t_ack, oid: Number.isFinite(oid) ? oid : null }, "http_post_ack");
    return { orderId: Number.isFinite(oid) ? oid : null, status: st, t_ack, path: "http" };
  }

  // Wait for fill hot-path using existing userFills cache/waiters
  async placeAndWaitFill(signedPayload: any, timeoutMs = 60_000, graceMs = 250): Promise<{ orderId: number | null; fill?: FillAgg; path: "ws" | "http" | "ws->http"; t_ack?: number }> {
    const place = await this.placeOrderWS(signedPayload, "auto");
    const oid = place.orderId;
    if (!oid) return { orderId: null, path: place.path, t_ack: place.t_ack };

    // short grace — many fills arrive almost immediately
    try {
      const r = await Promise.race([
        (this as any).waitFill?.(oid, graceMs),
        sleep(graceMs + 10).then(() => ({ __t: true }))
      ]);
      if (!(r as any).__t) return { orderId: oid, fill: r, path: place.path, t_ack: place.t_ack };
    } catch {}

    // normal wait
    const r2 = await (this as any).waitFill?.(oid, timeoutMs);
    return { orderId: oid, fill: r2, path: place.path, t_ack: place.t_ack };
  }

  // Status/cancel stubs (optional for future)
  async status(orderId: number) {
    /* optionally call persistent HTTP client for order status */
    return { orderId, todo: true };
  }

  async cancelOrder(payload: any) {
    /* implement signed cancel via WS post or HTTP fallback */
    return { ok: false, todo: true };
  }

  async getBBOForPair(base: string, quote: string) {
    const idx = this.getPairIndex(base, quote);
    if (idx == null) return null;
    const coin = this.getCoinIdByPairIndex(idx);
    if (!coin) return null;

    // Check BBO cache first (fastest path)
    const b = this.bbo.get(coin);
    if (b) return b;

    // Check mids cache (fast path, no subscription needed)
    const mid = this.mids.get(coin);
    if (Number.isFinite(mid!)) {
      // Ensure book subscription for future calls (fire and forget)
      this.ensureBook(coin).catch(() => {}); // Don't await - just trigger subscription
      const spread = mid! * 0.001;
      return { bid: mid! - spread, ask: mid! + spread, ts: Date.now() };
    }

    // No mids - ensure book subscription for future
    this.ensureBook(coin).catch(() => {}); // Don't await - trigger subscription for next time
    return null;
  }

  // ---- public API used by IPC
  getBestBidAsk(coinId: string): { bid: number; ask: number } | null {
    // Using mids cache with ±0.1% as a simple spread until l2Book is wired
    const mid = this.mids.get(coinId);
    if (mid === undefined || !Number.isFinite(mid)) return null;
    const s = mid * 0.001;
    return { bid: mid - s, ask: mid + s };
  }

  waitFill(orderId: number, timeoutMs = 60000): Promise<AggFill> {
    const cached = this.fills.get(orderId);
    if (cached?.done) return Promise.resolve(cached);

    return new Promise((res, rej) => {
      const set = this.fillWaiters.get(orderId) ?? new Set<(v: AggFill) => void>();
      set.add(res);
      this.fillWaiters.set(orderId, set);

      const t = setTimeout(() => {
        const s = this.fillWaiters.get(orderId);
        s?.delete(wrap);
        if (s && s.size === 0) {
          this.fillWaiters.delete(orderId);
        }
        rej(new Error("timeout"));
      }, timeoutMs);

      // ensure resolver clears timeout
      const wrap = (v: AggFill) => {
        clearTimeout(t);
        const s = this.fillWaiters.get(orderId);
        s?.delete(wrap);
        if (s && s.size === 0) {
          this.fillWaiters.delete(orderId);
        }
        res(v);
      };

      set.delete(res);
      set.add(wrap);
    });
  }

  waitForBalanceIncrease(user: string, tokenId: number, minDelta: bigint, timeoutMs = 120000): Promise<{ ok: boolean; delta: bigint }> {
    const u = user.toLowerCase();
    const decimals = this.getDecimals(tokenId) ?? 6;
    const start = this.balances.get(u)?.get(tokenId) ?? 0n;
    
    log.info({ user: u, tokenId, minDelta: minDelta.toString(), start: start.toString(), decimals }, "waitForBalanceIncrease_start");

    return new Promise((res) => {
      let lastDelta = 0n;
      
      const onMsg = (buf: Buffer) => {
        let msg: any;
        try {
          msg = JSON.parse(buf.toString());
        } catch {
          return;
        }
        if (msg.channel !== "spotClearinghouseState") return;
        
        // The WS message includes user in data for our subscription
        const msgUser = (msg.data?.user ?? "").toLowerCase();
        log.info({ msgUser, expectedUser: u, balanceCount: msg.data?.balances?.length }, "waitForBalanceIncrease_msg");
        
        if (msgUser && msgUser !== u) return;
        
        const balEntry = msg.data?.balances?.find((b: any) => Number(b.tokenId ?? b.token) === tokenId);
        if (!balEntry) {
          const availableTokens = msg.data?.balances?.map((b: any) => Number(b.tokenId ?? b.token)).slice(0, 10);
          log.info({ tokenId, availableTokens }, "waitForBalanceIncrease_token_not_in_msg");
          return;
        }
        
        const cur = parseDecimalToBigInt(balEntry.total ?? "0", decimals);
        lastDelta = cur - start;
        
        log.info({ tokenId, cur: cur.toString(), start: start.toString(), delta: lastDelta.toString(), minDelta: minDelta.toString() }, "waitForBalanceIncrease_update");
        
        if (lastDelta >= minDelta) {
          cleanup();
          log.info({ tokenId, delta: lastDelta.toString() }, "waitForBalanceIncrease_success");
          res({ ok: true, delta: lastDelta });
        }
      };

      const cleanup = () => {
        this.ws?.removeListener("message", onMsg);
      };

      this.ws?.on("message", onMsg);

      setTimeout(() => {
        cleanup();
        log.warn({ tokenId, timeoutMs, lastDelta: lastDelta.toString() }, "waitForBalanceIncrease_timeout");
        res({ ok: false, delta: lastDelta });
      }, timeoutMs);
    });
  }

  /**
   * Wait for a spot transfer to a recipient via userNonFundingLedgerUpdates
   * This is the real-time method for EVM→Core bridge detection
   */
  waitForSpotTransfer(
    token: string,      // Token symbol (e.g., "KNTQ")
    recipient: string,  // Recipient address (our address for EVM→Core)
    minAmount: number,  // Minimum amount (human readable)
    timeoutMs = 30000
  ): Promise<{ ok: boolean; amount: number; hash?: string }> {
    const waiterKey = `${token}:${recipient.toLowerCase()}`;
    
    log.info({ token, recipient, minAmount, timeoutMs, waiterKey }, "waitForSpotTransfer_start");
    
    return new Promise((resolve) => {
      const timeoutId = setTimeout(() => {
        this.spotTransferWaiters.delete(waiterKey);
        log.warn({ token, recipient, minAmount, timeoutMs }, "waitForSpotTransfer_timeout");
        resolve({ ok: false, amount: 0 });
      }, timeoutMs);
      
      this.spotTransferWaiters.set(waiterKey, {
        token,
        minAmount,
        resolve,
        timeoutId
      });
    });
  }

  getBalance(user: string, tokenId: number): bigint | null {
    const u = user.toLowerCase();
    const bal = this.balances.get(u)?.get(tokenId);
    return bal !== undefined ? bal : null;
  }

  getAllBalances(user: string): Map<number, bigint> | null {
    const u = user.toLowerCase();
    const userBalances = this.balances.get(u);
    return userBalances ? new Map(userBalances) : null;
  }

  subscribeL2Book(coinId: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ method: "subscribe", subscription: { type: "l2Book", coin: coinId } }));
    }
  }

  unsubscribeL2Book(coinId: string): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ method: "unsubscribe", subscription: { type: "l2Book", coin: coinId } }));
    }
  }
}
