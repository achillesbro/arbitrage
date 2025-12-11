import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import type { PlaceLimitParams, PlaceResult, FillResult, WsUserFillsMessage } from "./types.js";
import { formatPrice, formatSize } from "./utils.js";
import type { CoreWebSocket } from "./ws.js";
import type { DaemonClient } from "./daemonClient.js";
import { CoreHttp, endpoints, buildSignedOrderPayload } from "./index.js";
import { performance } from "node:perf_hooks";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function withRetry<T>(
  fn: () => Promise<T>,
  maxTries = 3,
  baseDelayMs = 100
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < maxTries; i++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      const status = e?.statusCode ?? e?.status ?? 0;
      if (status === 429 || (status >= 500 && status < 600)) {
        if (i < maxTries - 1) {
          const delay = Math.min(baseDelayMs * Math.pow(2, i), 800);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
      }
      throw e;
    }
  }
  throw lastErr;
}

export class OrderSvc {
  private client: ExchangeClient;
  private walletAddress: `0x${string}`;
  private infoClient: InfoClient;
  private http: CoreHttp;
  private fillCache = new Map<string, FillResult>(); // Map<orderId, FillResult>
  private fillWaiters = new Map<string, Set<(fill: FillResult) => void>>(); // Map<orderId, Set<resolvers>>
  private hasLoggedFirstFill = false;
  private account: ReturnType<typeof privateKeyToAccount>;
  private privateKey: `0x${string}`;

  constructor(privateKey: `0x${string}`, private ws?: CoreWebSocket, private daemon?: DaemonClient) {
    this.privateKey = privateKey;
    const transport = new HttpTransport();
    this.account = privateKeyToAccount(privateKey);
    this.client = new ExchangeClient({ wallet: this.account, transport });
    this.walletAddress = this.account.address;
    this.infoClient = new InfoClient({ transport });
    const { rest } = endpoints("mainnet");
    this.http = new CoreHttp(`${rest}/info`, `${rest}/exchange`);
    
    if (this.ws) {
      this.setupWebSocket();
    }
  }

  private setupWebSocket(): void {
    if (!this.ws) return;

    const walletAddress = process.env.WALLET_ADDRESS || this.walletAddress;
    
    // Subscribe to userFills
    this.ws.subscribe({
      type: "userFills",
      user: walletAddress
    });

    // Handle messages
    this.ws.onMessage((message) => {
      if (message.channel === "userFills" && message.data) {
        // Only log first message to avoid spam, but always process
        if (!this.hasLoggedFirstFill) {
          console.log("[OrderSvc] Received userFills message (first):", JSON.stringify(message, null, 2).substring(0, 500));
          this.hasLoggedFirstFill = true;
        }
        this.handleUserFillsUpdate(message as WsUserFillsMessage);
      }
    });

    // Connect if not already connected
    if (!this.ws.connected) {
      this.ws.connect().catch((err) => {
        console.error("[OrderSvc] WebSocket connect failed:", err);
      });
    }
  }

  private handleUserFillsUpdate(message: WsUserFillsMessage): void {
    // Handle both array format and object format (object might have 'fills' property or be the fill itself)
    let fills: any[] = [];
    if (Array.isArray(message.data)) {
      fills = message.data;
    } else if (message.data && typeof message.data === "object") {
      // Try common property names
      if (Array.isArray((message.data as any).fills)) {
        fills = (message.data as any).fills;
      } else if (Array.isArray((message.data as any).data)) {
        fills = (message.data as any).data;
      } else {
        // Single fill object
        fills = [message.data];
      }
    } else {
      console.warn("[OrderSvc] userFills message data format unknown:", typeof message.data, message.data);
      return;
    }

    for (const fill of fills) {
      // Try multiple field names for order ID (oid, cloid, orderId)
      const orderId = String(fill.oid ?? fill.cloid ?? fill.orderId ?? "");
      if (!orderId || orderId === "0" || orderId === "undefined" || orderId === "null") {
        console.debug("[OrderSvc] Skipping fill with invalid orderId:", fill);
        continue;
      }

      // Normalize orderId for consistent matching
      const normalizedOrderId = String(orderId);

      const sz = Number(fill.sz || 0);
      const px = Number(fill.px || 0);
      const time = fill.time ? Number(fill.time) : Date.now();
      
      if (sz <= 0 || px <= 0) {
        console.debug("[OrderSvc] Skipping fill with invalid size/price:", { orderId: normalizedOrderId, sz, px });
        continue;
      }
      
      // Only log if we have waiters for this orderId to reduce noise
      const hasWaiters = this.fillWaiters.has(normalizedOrderId) || this.fillWaiters.has(orderId);
      if (hasWaiters) {
        console.log(`[OrderSvc] Received fill via WebSocket for waited orderId=${normalizedOrderId}, sz=${sz}, px=${px}`);
      }
      
      // Aggregate fills for the same order
      const existing = this.fillCache.get(normalizedOrderId);
      let result: FillResult;
      if (existing) {
        // Update with weighted average
        const totalSz = existing.filledSz + sz;
        const totalCost = existing.filledSz * existing.avgPx + sz * px;
        result = {
          filledSz: totalSz,
          avgPx: totalCost / totalSz,
          ts: Math.max(existing.ts, time)
        };
      } else {
        result = {
          filledSz: sz,
          avgPx: px,
          ts: time
        };
      }
      
      this.fillCache.set(normalizedOrderId, result);
      
      // Notify waiters - try both original and normalized orderId
      const waiters = this.fillWaiters.get(normalizedOrderId) || this.fillWaiters.get(orderId);
      if (waiters && result.filledSz > 0) {
        console.log(`[OrderSvc] Notifying ${waiters.size} waiters for orderId=${normalizedOrderId}`);
        for (const resolve of waiters) {
          resolve(result);
        }
        waiters.clear();
        // Clean up both keys
        this.fillWaiters.delete(normalizedOrderId);
        this.fillWaiters.delete(orderId);
      }
    }
  }

  /**
   * Place order with automatic routing: daemon if available and enabled, otherwise HTTP.
   * This is the main entry point that handles routing logic.
   */
  async placeLimitIOCAuto(p: PlaceLimitParams, useDaemon: boolean = false): Promise<PlaceResult> {
    if (useDaemon && this.daemon && this.daemon.isConnected) {
      return this.placeLimitIOCViaDaemon(p);
    }
    return this.placeLimitIOC(p);
  }

  /**
   * Place order via daemon (WS/HTTP) with client-side signing.
   * This method handles all the business logic: action building, signing, and daemon submission.
   * Falls back to HTTP path if signing fails (signer not accessible).
   */
  async placeLimitIOCViaDaemon(p: PlaceLimitParams): Promise<PlaceResult> {
    if (!this.daemon) {
      throw new Error("daemon_not_available");
    }

    // Build action exactly like HTTP path does
    const tif = p.tif === "IOC" ? "Ioc" : "Gtc";
    const maxPriceDecimals = 8 - p.szDecimals;
    const priceStr = formatPrice(p.limitPx, 5, maxPriceDecimals);
    const sizeStr = formatSize(p.sz, p.szDecimals);

    const action = {
      type: "order",
      orders: [{
        a: p.assetId,
        b: p.isBuy,
        p: priceStr,
        s: sizeStr,
        r: false,
        t: { limit: { tif } }
      }],
      grouping: "na"
    };

    // Try to sign locally using ExchangeClient
    try {
      const signedPayload = await buildSignedOrderPayload(this.client, action, {
        nonce: Date.now(),
        vaultAddress: process.env.VAULT_ADDRESS as `0x${string}` | undefined
      });

      // Submit via daemon (always use "auto" mode - WS with HTTP fallback)
      const res = await this.daemon.placeAndWaitFill({
        signedPayload,
        timeoutMs: Number(process.env.FILL_TIMEOUT_MS || "60000"),
        graceMs: Number(process.env.FAST_FILL_GRACE_MS || "250"),
        mode: "auto"
      });

      // Convert daemon response to PlaceResult format
      if (res.orderId) {
        const fill = res.fill;
        if (fill) {
          return {
            ok: true,
            orderId: String(res.orderId),
            immediateFill: {
              filledSz: fill.filledSz,
              avgPx: fill.avgPx,
              ts: Date.now()
            }
          } as PlaceResult & { immediateFill?: FillResult };
        }
        return { ok: true, orderId: String(res.orderId) };
      }
      return { ok: false, err: "ORDER_REJECTED" };
    } catch (e: any) {
      // If signing fails (signer not accessible), fall back to HTTP path
      if (e?.message?.includes("signer_not_exposed") || e?.message?.includes("signing_unavailable")) {
        if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
          console.log(JSON.stringify({ 
            event: "daemon_submit_fallback_signing", 
            error: e?.message,
            reason: "signer_not_accessible"
          }));
        }
        // Fall back to normal HTTP path
        return this.placeLimitIOC(p);
      }
      // Re-throw other errors
      throw e;
    }
  }

  async placeLimitIOC(p: PlaceLimitParams): Promise<PlaceResult> {
    return withRetry(async () => {
      try {
        const tif = p.tif === "IOC" ? "Ioc" : "Gtc";
        
        // Format price: max 5 sig figs, max (8 - szDecimals) decimals for spot
        const maxPriceDecimals = 8 - p.szDecimals;
        const priceStr = formatPrice(p.limitPx, 5, maxPriceDecimals);
        
        // Format size: round to szDecimals
        const sizeStr = formatSize(p.sz, p.szDecimals);
        
        performance.mark("order_http_start");
        const res = await this.client.order({
          orders: [{
            a: p.assetId,  // Asset ID (Number): 10000 + pairIndex for spot
            b: p.isBuy,
            p: priceStr,
            s: sizeStr,
            r: false,
            t: { limit: { tif } }
          }],
          grouping: "na"
        });
        performance.mark("order_http_end");
        
        if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
          try {
            const httpDuration = performance.measure("order_http", "order_http_start", "order_http_end").duration;
            console.log(JSON.stringify({ event: "order_http_timing", duration_ms: httpDuration }));
          } catch {}
        }
        
        if (res.status !== "ok") {
          // Extract structured error from response
          let errMsg = "UNKNOWN";
          if ("response" in res && typeof res.response === "object" && res.response !== null) {
            const resp = res.response as any;
            if (resp.type === "order") {
              const statuses = resp.data?.statuses ?? [];
              if (statuses.length > 0 && typeof statuses[0] === "object" && "error" in statuses[0]) {
                errMsg = String(statuses[0].error ?? "UNKNOWN");
              } else {
                errMsg = "Order rejected";
              }
            } else {
              errMsg = String(resp);
            }
          } else if ("response" in res) {
            errMsg = String(res.response);
          }
          return { ok: false, err: errMsg };
        }
        
        if ("response" in res && res.response.type === "order") {
          const statuses = res.response.data?.statuses ?? [];
          if (statuses.length === 0) {
            return { ok: false, err: "No status in response" };
          }
          const status = statuses[0] as any;
          
          // Instrument response for diagnostics
          const orderIdRaw = (status as any)?.resting?.oid ?? (status as any)?.filled?.oid ?? (status as any)?.error?.oid;
          const hasError = "error" in status;
          const hasResting = "resting" in status;
          const hasFilled = "filled" in status;
          
          if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
            console.log(JSON.stringify({
              event: "order_placement_response",
              raw: {
                status: hasError ? "error" : hasResting ? "resting" : hasFilled ? "filled" : "unknown",
                filled: hasFilled,
                resting: hasResting,
                error: hasError,
                oid: orderIdRaw,
                status_obj: status
              }
            }));
          }
          
          if (hasError) {
            return { ok: false, err: (status as any).error ?? "Order error" };
          }
          if (hasResting) {
            return { ok: true, orderId: String((status as any).resting.oid) };
          }
          if (hasFilled) {
            const filledStatus = (status as any).filled;
            const filledOid = String(filledStatus.oid);
            const orderIdNum = Number(filledOid);
            // Check if response includes fill details (totalSz, avgPx)
            const responseHasFillDetails = filledStatus.totalSz && filledStatus.avgPx;
            
            if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
              console.log(JSON.stringify({
                event: "filled_status_check",
                orderId: orderIdNum,
                hasDaemon: !!this.daemon,
                responseHasFillDetails,
                filledStatus: JSON.stringify(filledStatus)
              }));
            }
            
            // If response includes fill details, use them directly (fastest path)
            if (responseHasFillDetails) {
              const fillFromResponse: FillResult = {
                filledSz: Number(filledStatus.totalSz),
                avgPx: Number(filledStatus.avgPx),
                ts: Date.now()
              };
              if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
                console.log(JSON.stringify({ 
                  event: "fill_from_response", 
                  orderId: orderIdNum, 
                  fill: fillFromResponse
                }));
              }
              return { ok: true, orderId: filledOid, immediateFill: fillFromResponse };
            }
            
            // Immediate fill fast-path: try daemon cache, then HTTP, then normal wait
            if (this.daemon && Number.isFinite(orderIdNum)) {
              try {
                const graceMs = Number(process.env.FAST_FILL_GRACE_MS || "200");
                // Try daemon cache quickly
                const daemonFill = await Promise.race([
                  this.daemon.call("waitFill", { orderId: orderIdNum, timeoutMs: graceMs }),
                  sleep(graceMs + 25).then(() => ({ __t: true }))
                ]);
                if (!(daemonFill as any).__t) {
                  if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
                    console.log(JSON.stringify({ event: "fill_fastpath_ws", orderId: orderIdNum, fill: daemonFill }));
                  }
                  return { ok: true, orderId: filledOid, immediateFill: daemonFill };
          }
                // Fall through to HTTP check
              } catch (e) {
                if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
                  console.log(JSON.stringify({ event: "fill_fastpath_ws_error", orderId: orderIdNum, error: String(e) }));
                }
                // Fall through to HTTP check
              }
              // One HTTP fallback
              try {
                const httpFill = await this.getFillByOrderId(orderIdNum);
                if (httpFill) {
                  if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
                    console.log(JSON.stringify({ event: "fill_fastpath_http", orderId: orderIdNum, fill: httpFill }));
                  }
                  return { ok: true, orderId: filledOid, immediateFill: httpFill };
                }
              } catch (e) {
                // Fall through to normal wait
              }
            }
            
            // Check local cache
            if (this.fillCache.has(filledOid)) {
              const cached = this.fillCache.get(filledOid);
              if (cached && cached.filledSz > 0) {
                return { ok: true, orderId: filledOid };
              }
            }
            return { ok: true, orderId: filledOid };
          }
        }
        return { ok: false, err: "UNKNOWN_RESPONSE" };
      } catch (e: any) {
        return { ok: false, err: e?.message ?? String(e) };
      }
    });
  }

  async cancel(assetId: number, orderId: string): Promise<void> {
    await withRetry(async () => {
      await this.client.cancel({
        cancels: [{
          a: assetId,  // Asset ID (Number)
          o: Number(orderId)  // Order ID (Number)
        }]
      });
    });
  }

  private async getFillByOrderId(orderId: number): Promise<FillResult | null> {
    try {
      // Query user fills and filter by orderId
      const r = await this.http.info<any>({
        type: "userFills",
        user: this.walletAddress
      });
      const fills = r?.fills || r?.data?.fills || [];
      if (!fills.length) return null;

      // Filter and aggregate fills for this orderId
      let sz = 0;
      let pxSz = 0;
      let lastPx = 0;
      let found = false;
      for (const f of fills) {
        const oid = Number(f.oid ?? f.cloid ?? f.orderId);
        if (oid === orderId) {
          found = true;
          const s = Number(f.sz);
          const p = Number(f.px);
          if (Number.isFinite(s) && Number.isFinite(p) && s > 0 && p > 0) {
            sz += s;
            pxSz += s * p;
            lastPx = p;
          }
        }
      }
      if (!found || sz === 0) return null;

      const avgPx = sz ? pxSz / sz : 0;
      return {
        filledSz: sz,
        avgPx,
        ts: Date.now()
      };
    } catch {
      return null;
    }
  }

  async waitFill(orderId: string, timeoutMs = 5000): Promise<FillResult | null> {
    // Normalize orderId to string
    const normalizedOrderId = String(orderId);
    
    // Check cache first (WebSocket updates) - try both formats
    const cached = this.fillCache.get(normalizedOrderId) || this.fillCache.get(orderId);
    if (cached && cached.filledSz > 0) {
      return cached;
    }

    // Try daemon first if available (hot-path)
    if (this.daemon) {
      try {
        const orderIdNum = Number(orderId);
        if (Number.isFinite(orderIdNum)) {
          const result = await this.daemon.call("waitFill", { orderId: orderIdNum, timeoutMs: timeoutMs ?? 60000 });
          return {
            filledSz: result.filledSz,
            avgPx: result.avgPx,
            ts: Date.now()
          };
        }
      } catch {
        // Fall through to WS/HTTP
      }
    }

    // If WebSocket available, wait for fill event
    if (this.ws && this.ws.connected) {
      return new Promise<FillResult | null>((resolve) => {
        const timeout = setTimeout(() => {
          const waiters = this.fillWaiters.get(normalizedOrderId);
          if (waiters) {
            waiters.delete(resolver);
            if (waiters.size === 0) {
              this.fillWaiters.delete(normalizedOrderId);
            }
          }
          // Fall through to HTTP polling
          resolve(null);
        }, timeoutMs);

        const resolver = (fill: FillResult) => {
          clearTimeout(timeout);
          const waiters = this.fillWaiters.get(normalizedOrderId);
          if (waiters) {
            waiters.delete(resolver);
            if (waiters.size === 0) {
              this.fillWaiters.delete(normalizedOrderId);
            }
          }
          resolve(fill);
        };

        if (!this.fillWaiters.has(normalizedOrderId)) {
          this.fillWaiters.set(normalizedOrderId, new Set());
        }
        this.fillWaiters.get(normalizedOrderId)!.add(resolver);
      }).then((result) => {
        // If WebSocket returned a result, use it; otherwise fall through to HTTP
        if (result) {
          return result;
        }
        // Continue to HTTP polling below
        return this.waitFillHttp(normalizedOrderId, timeoutMs);
      });
    }

    // Fallback to HTTP polling
    return this.waitFillHttp(normalizedOrderId, timeoutMs);
  }

  private async waitFillHttp(orderId: string, timeoutMs: number): Promise<FillResult | null> {
    const start = Date.now();
    const normalizedOrderId = String(orderId);
    
    while (Date.now() - start < timeoutMs) {
      // Check cache again (might have been updated by WebSocket)
      const cachedNow = this.fillCache.get(normalizedOrderId) || this.fillCache.get(orderId);
      if (cachedNow && cachedNow.filledSz > 0) {
        return cachedNow;
      }

      try {
        // Query user fills to check if order was filled
        const fills = await this.infoClient.userFills({ user: this.walletAddress });
        
        if (fills && Array.isArray(fills)) {
          // Find fills for this order ID - try multiple formats
          const orderFills = fills.filter((f: any) => {
            const oid = String(f.cloid ?? f.oid ?? f.orderId ?? "");
            return oid === normalizedOrderId || oid === String(orderId) || String(oid) === String(orderId);
          });
          
          if (orderFills.length > 0) {
            let filledSz = 0;
            let cost = 0;
            for (const f of orderFills) {
              const sz = Number(f.sz || 0);
              const px = Number(f.px || 0);
              filledSz += sz;
              cost += px * sz;
            }
            if (filledSz > 0) {
              const result = { filledSz, avgPx: cost / filledSz, ts: Date.now() };
              // Update cache
              this.fillCache.set(orderId, result);
              return result;
            }
          }
        }
      } catch (e) {
        // Ignore query errors, continue polling
      }
      await new Promise(r => setTimeout(r, 400));
    }
    return null;
  }
}
