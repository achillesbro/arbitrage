import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import type { CoreBridgeResult } from "./types.js";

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

// Core→EVM uses spotSend to the system address (credits EVM contract, then onward to recipient).
export class CoreBridge {
  private client: ExchangeClient;

  constructor(privateKey: `0x${string}`) {
    const transport = new HttpTransport();
    const account = privateKeyToAccount(privateKey);
    this.client = new ExchangeClient({ wallet: account, transport });
  }

  async coreToEvm(params: { tokenId: number; amount: number; evmRecipient: `0x${string}` }): Promise<CoreBridgeResult> {
    return withRetry(async () => {
      // SDK spotSend API
      const res = await this.client.spotSend({
        destination: params.evmRecipient,
        amount: String(params.amount),
        token: String(params.tokenId)
      });
      if (res.status !== "ok") {
        const errMsg = "response" in res ? String(res.response) : "BRIDGE_FAIL";
        throw new Error(errMsg);
      }
      // Extract txHash from response - structure may vary
      const txHash = "response" in res && typeof res.response === "object" && "txHash" in res.response 
        ? String(res.response.txHash) 
        : "";
      return { txHash };
    });
  }
}
