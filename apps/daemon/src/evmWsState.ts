/**
 * EVM WebSocket State Manager
 * Maintains hot WS connection to Alchemy for fast tx confirmation
 * Subscribes to newHeads and tx-specific logs
 */

import WebSocket from "ws";
import { createPublicClient, http, type Hash, type TransactionReceipt, type Log } from "viem";
import { log } from "@arb/hypercore";

const ERC20_TRANSFER_TOPIC = "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";

type TxWaiter = {
  hash: Hash;
  resolve: (receipt: TransactionReceipt) => void;
  reject: (err: Error) => void;
  t0: number;
  timeoutId: NodeJS.Timeout;
  // Optional: watch for specific log instead of polling receipt
  watchAddress?: `0x${string}`;
  watchTopic?: string;
};

export class EvmWsState {
  private ws: WebSocket | null = null;
  private wsUrl: string;
  private httpUrl: string;
  private httpClient: ReturnType<typeof createPublicClient>;
  
  public connected = false;
  public lastError: string | null = null;
  private lastBlockNumber: bigint = 0n;
  private lastBlockTime: number = 0;
  
  // Gas price from latest block (cached)
  private cachedBaseFee: bigint = 0n;
  private cachedGasPrice: bigint = 0n;
  private gasPriceUpdatedAt: number = 0;
  
  // Nonce tracking per address
  private nonceCache = new Map<string, { nonce: number; updatedAt: number }>();
  private noncePendingTx = new Map<string, number>(); // address -> count of pending txs
  
  // Pending tx confirmations
  private txWaiters = new Map<string, TxWaiter>();
  
  // Stats
  private stats = {
    blocksReceived: 0,
    txConfirmed: 0,
    avgConfirmTime: 0,
    wsReconnects: 0,
  };

  constructor(wsUrl: string, httpUrl: string) {
    this.wsUrl = wsUrl;
    this.httpUrl = httpUrl;
    this.httpClient = createPublicClient({ transport: http(httpUrl) });
  }

  async start(): Promise<void> {
    this.loopConnect().catch((e) => {
      log.error({ err: e }, "evm_ws_loopConnect_error");
    });
  }

  private async loopConnect(): Promise<void> {
    let backoff = 1000;
    
    while (true) {
      try {
        await this.connectOnce();
        this.connected = true;
        this.lastError = null;
        backoff = 1000; // Reset backoff on success
        log.info({ url: this.wsUrl }, "evm_ws_connected");
        
        // Wait until socket closes
        await new Promise<void>((res) => {
          if (!this.ws) {
            res();
            return;
          }
          this.ws.once("close", () => res());
        });
        
        this.connected = false;
        this.lastError = "socket_closed";
        this.stats.wsReconnects++;
        log.warn("evm_ws_closed_reconnecting");
      } catch (e: any) {
        this.connected = false;
        this.lastError = e?.message ?? String(e);
        log.warn({ error: this.lastError, backoff }, "evm_ws_connect_failed");
      }
      
      // Exponential backoff with jitter
      const jitter = Math.floor(Math.random() * 300);
      const delay = Math.min(backoff, 30000) + jitter;
      await new Promise((res) => setTimeout(res, delay));
      backoff = Math.min(backoff * 2, 30000);
    }
  }

  private async connectOnce(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.wsUrl);
      
      const timeout = setTimeout(() => {
        this.ws?.close();
        reject(new Error("ws_connect_timeout"));
      }, 10000);
      
      this.ws.on("open", () => {
        clearTimeout(timeout);
        
        // Subscribe to newHeads
        this.ws!.send(JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "eth_subscribe",
          params: ["newHeads"]
        }));
        
        resolve();
      });
      
      this.ws.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
      
      this.ws.on("message", (data) => {
        this.handleMessage(data.toString());
      });
      
      this.ws.on("close", () => {
        // Will be caught by loopConnect
      });
    });
  }

  private handleMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    
    // Handle subscription confirmation
    if (msg.id && msg.result) {
      log.debug({ subscriptionId: msg.result }, "evm_ws_subscribed");
      return;
    }
    
    // Handle newHeads notification
    if (msg.method === "eth_subscription" && msg.params?.result?.number) {
      const block = msg.params.result;
      const blockNumber = BigInt(block.number);
      this.lastBlockNumber = blockNumber;
      this.lastBlockTime = Date.now();
      this.stats.blocksReceived++;
      
      // Cache gas price from block header
      if (block.baseFeePerGas) {
        this.cachedBaseFee = BigInt(block.baseFeePerGas);
        // Estimate gas price: baseFee + small priority fee (1 gwei)
        this.cachedGasPrice = this.cachedBaseFee + 1_000_000_000n;
        this.gasPriceUpdatedAt = Date.now();
      }
      
      log.debug({ 
        block: blockNumber.toString(),
        baseFee: this.cachedBaseFee.toString()
      }, "evm_ws_new_block");
      
      // Check pending tx confirmations
      this.checkPendingTx();
    }
    
    // Handle logs subscription (for tx-specific watching)
    if (msg.method === "eth_subscription" && msg.params?.result?.transactionHash) {
      const txHash = msg.params.result.transactionHash.toLowerCase();
      const waiter = this.txWaiters.get(txHash);
      if (waiter) {
        // Log received for our tx - fetch full receipt
        this.confirmTx(waiter);
      }
    }
  }

  private async checkPendingTx(): Promise<void> {
    // On each new block, check all pending tx
    const promises: Promise<void>[] = [];
    
    for (const [hash, waiter] of this.txWaiters) {
      promises.push(this.tryConfirmTx(waiter));
    }
    
    await Promise.allSettled(promises);
  }

  private async tryConfirmTx(waiter: TxWaiter): Promise<void> {
    try {
      const receipt = await this.httpClient.getTransactionReceipt({ hash: waiter.hash });
      if (receipt) {
        this.confirmTx(waiter, receipt);
      }
    } catch {
      // Not mined yet, continue waiting
    }
  }

  private async confirmTx(waiter: TxWaiter, receipt?: TransactionReceipt): Promise<void> {
    // Remove from waiters
    this.txWaiters.delete(waiter.hash.toLowerCase());
    clearTimeout(waiter.timeoutId);
    
    // Get receipt if not provided
    if (!receipt) {
      try {
        receipt = await this.httpClient.getTransactionReceipt({ hash: waiter.hash });
      } catch (e) {
        waiter.reject(new Error(`Failed to get receipt: ${e}`));
        return;
      }
    }
    
    if (!receipt) {
      waiter.reject(new Error("Receipt not found after confirmation"));
      return;
    }
    
    // Update stats
    const confirmTime = Date.now() - waiter.t0;
    this.stats.txConfirmed++;
    this.stats.avgConfirmTime = 
      (this.stats.avgConfirmTime * (this.stats.txConfirmed - 1) + confirmTime) / this.stats.txConfirmed;
    
    log.info({ 
      hash: waiter.hash, 
      confirmTime, 
      block: receipt.blockNumber.toString(),
      status: receipt.status 
    }, "evm_tx_confirmed");
    
    waiter.resolve(receipt);
  }

  /**
   * Wait for transaction confirmation using hot WS connection
   * Much faster than cold WS or HTTP polling
   */
  async waitForTx(hash: Hash, timeoutMs = 30000): Promise<{ receipt: TransactionReceipt; confirmTime: number }> {
    const hashLower = hash.toLowerCase() as Hash;
    const t0 = Date.now();
    
    // Check if already confirmed
    try {
      const existing = await this.httpClient.getTransactionReceipt({ hash });
      if (existing) {
        const confirmTime = Date.now() - t0;
        log.info({ hash, confirmTime, status: "already_mined" }, "evm_tx_instant_confirm");
        return { receipt: existing, confirmTime };
      }
    } catch {
      // Not mined yet
    }
    
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        this.txWaiters.delete(hashLower);
        reject(new Error(`tx_timeout: ${hash} not confirmed after ${timeoutMs}ms`));
      }, timeoutMs);
      
      const waiter: TxWaiter = {
        hash,
        resolve: (receipt) => resolve({ receipt, confirmTime: Date.now() - t0 }),
        reject,
        t0,
        timeoutId,
      };
      
      this.txWaiters.set(hashLower, waiter);
      
      // If we already have a recent block, check immediately
      if (this.lastBlockNumber > 0n) {
        this.tryConfirmTx(waiter).catch(() => {});
      }
    });
  }

  /**
   * Subscribe to logs for a specific address/topic for faster confirmation
   * Useful when you know the expected Transfer event
   */
  subscribeToLogs(address: `0x${string}`, topics?: string[]): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      log.warn("evm_ws_not_connected_for_log_sub");
      return;
    }
    
    this.ws.send(JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "eth_subscribe",
      params: ["logs", { address, topics }]
    }));
  }

  // ==================== Gas Price ====================

  /**
   * Get cached gas price from latest block
   * Returns null if no recent block data (stale > 30s)
   */
  getCachedGasPrice(): { baseFee: bigint; gasPrice: bigint; age: number } | null {
    if (this.gasPriceUpdatedAt === 0) return null;
    const age = Date.now() - this.gasPriceUpdatedAt;
    if (age > 30_000) return null; // Too stale
    return {
      baseFee: this.cachedBaseFee,
      gasPrice: this.cachedGasPrice,
      age,
    };
  }

  // ==================== Nonce Management ====================

  /**
   * Get next nonce for an address
   * Uses cached value + pending tx count, or fetches from chain
   */
  async getNextNonce(address: `0x${string}`): Promise<number> {
    const addrLower = address.toLowerCase();
    const cached = this.nonceCache.get(addrLower);
    const pending = this.noncePendingTx.get(addrLower) ?? 0;
    
    // If cached and fresh (< 10s), use cached + pending
    if (cached && Date.now() - cached.updatedAt < 10_000) {
      return cached.nonce + pending;
    }
    
    // Fetch from chain
    const nonce = await this.httpClient.getTransactionCount({ address });
    this.nonceCache.set(addrLower, { nonce, updatedAt: Date.now() });
    this.noncePendingTx.set(addrLower, 0); // Reset pending count
    
    return nonce;
  }

  /**
   * Mark that a tx has been sent (increment pending count)
   * Call this after sendTransaction
   */
  markTxSent(address: `0x${string}`): void {
    const addrLower = address.toLowerCase();
    const current = this.noncePendingTx.get(addrLower) ?? 0;
    this.noncePendingTx.set(addrLower, current + 1);
  }

  /**
   * Mark that a tx has been confirmed (decrement pending, update cached nonce)
   * Call this after confirmation
   */
  markTxConfirmed(address: `0x${string}`, confirmedNonce: number): void {
    const addrLower = address.toLowerCase();
    const cached = this.nonceCache.get(addrLower);
    
    // Update cached nonce to confirmed + 1
    this.nonceCache.set(addrLower, {
      nonce: confirmedNonce + 1,
      updatedAt: Date.now(),
    });
    
    // Decrement pending
    const pending = this.noncePendingTx.get(addrLower) ?? 0;
    if (pending > 0) {
      this.noncePendingTx.set(addrLower, pending - 1);
    }
  }

  /**
   * Reset nonce cache for an address (e.g., after error)
   */
  resetNonceCache(address: `0x${string}`): void {
    const addrLower = address.toLowerCase();
    this.nonceCache.delete(addrLower);
    this.noncePendingTx.delete(addrLower);
  }

  health(): {
    connected: boolean;
    lastError: string | null;
    lastBlockNumber: string;
    lastBlockAge: number;
    pendingTx: number;
    stats: { blocksReceived: number; txConfirmed: number; avgConfirmTime: number; wsReconnects: number };
  } {
    return {
      connected: this.connected,
      lastError: this.lastError,
      lastBlockNumber: this.lastBlockNumber.toString(),
      lastBlockAge: this.lastBlockTime ? Date.now() - this.lastBlockTime : -1,
      pendingTx: this.txWaiters.size,
      stats: { ...this.stats },
    };
  }
}

