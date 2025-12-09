import { ExchangeClient, HttpTransport, InfoClient } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import type { PlaceLimitParams, PlaceResult, FillResult } from "./types.js";
import { formatPrice, formatSize } from "./utils.js";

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

  constructor(privateKey: `0x${string}`) {
    const transport = new HttpTransport();
    const account = privateKeyToAccount(privateKey);
    this.client = new ExchangeClient({ wallet: account, transport });
    this.walletAddress = account.address;
    this.infoClient = new InfoClient({ transport });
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
          const status = statuses[0];
          if ("error" in status) {
            return { ok: false, err: status.error ?? "Order error" };
          }
          if ("resting" in status) {
            return { ok: true, orderId: String(status.resting.oid) };
          }
          if ("filled" in status) {
            return { ok: true, orderId: String(status.filled.oid) };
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

  async waitFill(orderId: string, timeoutMs = 5000): Promise<FillResult | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        // Query user fills to check if order was filled
        // Note: This polls recent fills; for production, use a more efficient method if available
        const fills = await this.infoClient.userFills({ user: this.walletAddress });
        
        if (fills && Array.isArray(fills)) {
          // Find fills for this order ID
          const orderFills = fills.filter((f: any) => {
            const oid = f.cloid || f.oid || f.orderId;
            return String(oid) === String(orderId);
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
              return { filledSz, avgPx: cost / filledSz, ts: Date.now() };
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
