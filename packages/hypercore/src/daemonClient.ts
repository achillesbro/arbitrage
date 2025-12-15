import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import { v4 as uuid } from "uuid";

type Discovery = { port?: number; unixSocketPath?: string; token?: string };

export class DaemonClient {
  private socket?: net.Socket;
  private buf = "";
  private inflight = new Map<string, (m: any) => void>();
  private token = "";
  private path?: string;
  private port?: number;

  async connect() {
    // read discovery
    const file = `/tmp/hyperswap-${process.env.USER || "user"}/daemon.json`;
    const d: Discovery = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};

    this.token = d.token ?? "";

    if (d.unixSocketPath && fs.existsSync(d.unixSocketPath)) {
      this.path = d.unixSocketPath;
      await this.connectUnix(d.unixSocketPath);
      return;
    }

    if (d.port) {
      this.port = d.port;
      await this.connectTcp("127.0.0.1", d.port);
      return;
    }

    throw new Error("daemon_discovery_not_found");
  }

  private connectUnix(p: string) {
    return new Promise<void>((res, rej) => {
      const s = net.createConnection(p);
      s.setNoDelay(true);
      s.on("connect", () => {
        this.wire(s);
        res();
      });
      s.on("error", rej);
    });
  }

  private connectTcp(host: string, port: number) {
    return new Promise<void>((res, rej) => {
      const s = net.createConnection({ host, port });
      s.setNoDelay(true);
      s.on("connect", () => {
        this.wire(s);
        res();
      });
      s.on("error", rej);
    });
  }

  private wire(s: net.Socket) {
    this.socket = s;
    s.on("data", (chunk) => {
      this.buf += chunk.toString("utf8");
      let idx;
      while ((idx = this.buf.indexOf("\n")) >= 0) {
        const line = this.buf.slice(0, idx);
        this.buf = this.buf.slice(idx + 1);
        if (!line.trim()) continue;

        try {
          const msg = JSON.parse(line);
          const fn = this.inflight.get(msg.id);
          if (fn) {
            this.inflight.delete(msg.id);
            fn(msg);
          }
        } catch (e) {
          // Ignore parse errors
        }
      }
    });
  }

  async call(method: string, params?: any) {
    if (!this.socket) throw new Error("daemon_not_connected");

    const id = uuid();
    return new Promise<any>((res, rej) => {
      this.inflight.set(id, (m: any) => (m.ok ? res(m.result) : rej(new Error(m.error))));

      this.socket!.write(JSON.stringify({ id, method, params, token: this.token }) + "\n");
    });
  }

  disconnect(): void {
    if (this.socket) {
      this.socket.destroy();
      this.socket = undefined;
    }
    this.inflight.clear();
  }

  get isConnected(): boolean {
    return this.socket !== undefined;
  }

  // Convenience wrappers
  async metaInfo() {
    return this.call("metaInfo");
  }

  async getTokenId(symbol: string) {
    return this.call("getTokenId", { symbol });
  }

  async getPairIndex(base: string, quote: string) {
    return this.call("getPairIndex", { base, quote });
  }

  async getDecimals(tokenId: number) {
    return this.call("getDecimals", { tokenId });
  }

  async getBBOForPair(base: string, quote: string) {
    return this.call("getBBOForPair", { base, quote });
  }

  async getBalance(user: string, tokenId: number) {
    return this.call("getBalance", { user, tokenId });
  }

  async getAllBalances(user: string) {
    return this.call("getAllBalances", { user });
  }

  async getSpotMeta() {
    try {
      return await this.call("getSpotMeta");
    } catch (e: any) {
      // If meta not ready or other error, return null to trigger HTTP fallback
      if (e?.message === "meta_not_ready" || e?.message?.includes("meta")) {
        return null;
      }
      throw e;
    }
  }

  async placeOrder(params: { signedPayload: any; mode?: "auto" | "ws" | "http" }) {
    return this.call("placeOrder", params);
  }

  async placeAndWaitFill(params: { signedPayload: any; timeoutMs?: number; graceMs?: number; mode?: "auto" | "ws" | "http" }) {
    return this.call("placeAndWaitFill", params);
  }

  async status(orderId: number) {
    return this.call("status", { orderId });
  }

  async cancelOrder(params: { signedPayload: any }) {
    return this.call("cancelOrder", params);
  }

  /**
   * Wait for daemon to be ready (connected, subscriptions ready, meta ready).
   * Returns true when ready, false if timeout.
   */
  async waitForReady(timeoutMs = 1000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const h = await this.call("health");
        const mi = await this.metaInfo();
        if (h?.core?.connected && h?.core?.subsReady && mi?.ready) {
          return true;
        }
      } catch {
        // Continue waiting
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    return false;
  }

  // ==================== EVM WS Methods ====================

  /**
   * Get EVM WS health status
   */
  async evmHealth(): Promise<{
    connected: boolean;
    lastError: string | null;
    lastBlockNumber: string;
    lastBlockAge: number;
    pendingTx: number;
    stats: { blocksReceived: number; txConfirmed: number; avgConfirmTime: number; wsReconnects: number };
  } | null> {
    try {
      return await this.call("evmHealth");
    } catch (e: any) {
      if (e?.message === "evm_ws_not_configured") {
        return null;
      }
      throw e;
    }
  }

  /**
   * Wait for EVM transaction confirmation via hot WS connection
   * Much faster than cold WS or HTTP polling
   */
  async evmWaitForTx(hash: `0x${string}`, timeoutMs = 30000): Promise<{
    receipt: {
      blockNumber: string;
      transactionHash: string;
      status: string;
      gasUsed: string;
    };
    confirmTime: number;
  }> {
    return this.call("evmWaitForTx", { hash, timeoutMs });
  }

  /**
   * Check if EVM WS is available and connected
   */
  async isEvmWsReady(): Promise<boolean> {
    try {
      const health = await this.evmHealth();
      return health?.connected ?? false;
    } catch {
      return false;
    }
  }

  /**
   * Get cached gas price from daemon (from WS newHeads)
   * Returns null if not available or stale
   */
  async evmGetGasPrice(): Promise<{
    baseFee: string;
    gasPrice: string;
    age: number;
  } | null> {
    try {
      return await this.call("evmGetGasPrice");
    } catch (e: any) {
      if (e?.message === "gas_price_not_available" || e?.message === "evm_ws_not_configured") {
        return null;
      }
      throw e;
    }
  }

  /**
   * Get next nonce for an address (uses daemon's cached nonce + pending tx count)
   */
  async evmGetNextNonce(address: `0x${string}`): Promise<number> {
    const result = await this.call("evmGetNextNonce", { address });
    return result.nonce;
  }

  /**
   * Mark that a tx has been sent (so daemon can track pending nonces)
   */
  async evmMarkTxSent(address: `0x${string}`): Promise<void> {
    await this.call("evmMarkTxSent", { address });
  }

  /**
   * Mark that a tx has been confirmed (update daemon's nonce cache)
   */
  async evmMarkTxConfirmed(address: `0x${string}`, confirmedNonce: number): Promise<void> {
    await this.call("evmMarkTxConfirmed", { address, confirmedNonce });
  }

  /**
   * Reset nonce cache for an address (after errors)
   */
  async evmResetNonce(address: `0x${string}`): Promise<void> {
    await this.call("evmResetNonce", { address });
  }

  /**
   * Wait for a Transfer event to a specific recipient
   * Subscribes to logs BEFORE the transaction is sent for instant detection
   * Much faster than polling (~100ms vs 2-3s)
   * 
   * IMPORTANT: Call this BEFORE submitting the bridge transaction!
   */
  async evmWaitForTransfer(opts: {
    token: `0x${string}`;
    recipient: `0x${string}`;
    minAmount: bigint | string;
    timeoutMs?: number;
  }): Promise<{
    txHash: `0x${string}`;
    amount: string;
    blockNumber: string;
    confirmTime: number;
  }> {
    return this.call("evmWaitForTransfer", {
      token: opts.token,
      recipient: opts.recipient,
      minAmount: opts.minAmount.toString(),
      timeoutMs: opts.timeoutMs ?? 30000
    });
  }

  /**
   * Wait for a spot transfer to a recipient via userNonFundingLedgerUpdates
   * Used for EVM→Core bridge detection in real-time
   */
  async waitForSpotTransfer(opts: {
    token: string;      // Token symbol (e.g., "KNTQ")
    recipient: string;  // Recipient address
    minAmount: number;  // Minimum amount (human readable)
    timeoutMs?: number;
  }): Promise<{ ok: boolean; amount: number; hash?: string }> {
    return this.call("waitForSpotTransfer", {
      token: opts.token,
      recipient: opts.recipient,
      minAmount: opts.minAmount,
      timeoutMs: opts.timeoutMs ?? 30000
    });
  }
}
