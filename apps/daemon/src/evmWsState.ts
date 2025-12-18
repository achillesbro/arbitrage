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

type TransferWaiter = {
  token: `0x${string}`;
  recipient: `0x${string}`;
  minAmount: bigint;
  resolve: (result: { txHash: `0x${string}`; amount: bigint; blockNumber: bigint }) => void;
  reject: (err: Error) => void;
  t0: number;
  timeoutId: NodeJS.Timeout;
  subscriptionId?: string;
};

export class EvmWsState {
  private ws: WebSocket | null = null;
  private wsUrl: string;
  private httpUrl: string;
  private httpClient: ReturnType<typeof createPublicClient>;
  // Native RPC for log queries (more reliable than Alchemy for indexing)
  private nativeRpcClient: ReturnType<typeof createPublicClient>;
  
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
  
  // Pending Transfer event watchers (for bridge confirmation)
  private transferWaiters = new Map<string, TransferWaiter>();
  private subscriptionToWaiter = new Map<string, string>(); // subscriptionId -> waiterKey
  
  // Stats
  private stats = {
    blocksReceived: 0,
    txConfirmed: 0,
    avgConfirmTime: 0,
    wsReconnects: 0,
  };

  // newHeads subscribers (for reactive strategies)
  private newHeadListeners = new Set<(blockNumber: bigint) => void>();

  onNewHead(cb: (blockNumber: bigint) => void): () => void {
    this.newHeadListeners.add(cb);
    return () => this.newHeadListeners.delete(cb);
  }

  constructor(wsUrl: string, httpUrl: string, nativeRpcUrl?: string) {
    this.wsUrl = wsUrl;
    this.httpUrl = httpUrl;
    this.httpClient = createPublicClient({ transport: http(httpUrl) });
    // Use native RPC for log queries (better indexing), fallback to Alchemy
    const logRpcUrl = nativeRpcUrl || process.env.HYPEREVM_RPC_URL || "https://rpc.hyperliquid.xyz/evm";
    this.nativeRpcClient = createPublicClient({ transport: http(logRpcUrl) });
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
    
    // Check for subscription errors
    if (msg.id && msg.error) {
      log.warn({ id: msg.id, error: msg.error }, "evm_ws_subscription_error");
      
      // If this is a logs subscription error, reject any pending transfer waiter
      if (this.transferWaiters.size > 0 && msg.error?.message?.includes('logs')) {
        for (const [key, waiter] of this.transferWaiters.entries()) {
          if (!waiter.subscriptionId) {
            clearTimeout(waiter.timeoutId);
            waiter.reject(new Error(`logs subscription not supported: ${msg.error.message}`));
            this.transferWaiters.delete(key);
            break;
          }
        }
      }
      return;
    }
    
    // Handle subscription confirmation
    if (msg.id && msg.result && typeof msg.result === 'string') {
      const subscriptionId = msg.result;
      
      // Check if this is a transfer waiter subscription
      for (const [key, waiter] of this.transferWaiters.entries()) {
        if (!waiter.subscriptionId) {
          waiter.subscriptionId = subscriptionId;
          this.subscriptionToWaiter.set(subscriptionId, key);
          log.debug({ subscriptionId, token: waiter.token }, "evm_transfer_subscription_confirmed");
          break;
        }
      }
      
      log.debug({ subscriptionId }, "evm_ws_subscribed");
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

      // Notify listeners (best-effort; must not throw)
      for (const cb of this.newHeadListeners) {
        try {
          cb(blockNumber);
        } catch (e: any) {
          log.warn({ err: e?.message ?? String(e) }, "evm_ws_newhead_listener_error");
        }
      }
      
      // Check pending transfer waiters by fetching logs for this block
      if (this.transferWaiters.size > 0) {
        this.checkTransferWaitersOnNewBlock(blockNumber).catch(e => {
          log.warn({ err: e.message }, "transfer_waiter_block_check_failed");
        });
      }
    }
    
    // Handle logs subscription (for tx-specific watching)
    if (msg.method === "eth_subscription" && msg.params?.result?.transactionHash) {
      const logResult = msg.params.result;
      const txHash = logResult.transactionHash.toLowerCase();
      
      // Check if this is a tx waiter
      const waiter = this.txWaiters.get(txHash);
      if (waiter) {
        // Log received for our tx - fetch full receipt
        this.confirmTx(waiter);
      }
      
      // Check if this is a Transfer event for a transfer waiter
      // Try subscription mapping first, then fallback to matching by token+recipient
      if (logResult.topics?.[0] === ERC20_TRANSFER_TOPIC) {
        const subscriptionId = msg.params?.subscription;
        let transferWaiter: TransferWaiter | undefined;
        
        // Try subscription ID mapping
        if (subscriptionId) {
          const waiterKey = this.subscriptionToWaiter.get(subscriptionId);
          if (waiterKey) {
            transferWaiter = this.transferWaiters.get(waiterKey);
          }
        }
        
        // Fallback: match by token address (even if subscription ID not yet mapped)
        if (!transferWaiter && logResult.address) {
          const tokenAddr = (logResult.address as string).toLowerCase();
          for (const [key, waiter] of this.transferWaiters.entries()) {
            if (waiter.token.toLowerCase() === tokenAddr) {
              transferWaiter = waiter;
              break;
            }
          }
        }
        
        if (transferWaiter) {
          this.handleTransferLog(transferWaiter, logResult);
        }
      }
    }
  }
  
  private handleTransferLog(waiter: TransferWaiter, logResult: any): void {
    try {
      // Decode Transfer event: topics[2] = to (recipient), data = amount
      const toTopic = logResult.topics?.[2];
      if (!toTopic) return;
      
      // Check recipient matches (padded to 32 bytes)
      const expectedRecipient = '0x' + waiter.recipient.slice(2).toLowerCase().padStart(64, '0');
      if (toTopic.toLowerCase() !== expectedRecipient) return;
      
      // Decode amount from data
      const amount = BigInt(logResult.data);
      
      // Check minimum amount (with 0.01% tolerance)
      const tolerance = waiter.minAmount / 10000n;
      if (amount + tolerance < waiter.minAmount) {
        log.debug({ amount: amount.toString(), minAmount: waiter.minAmount.toString() }, "evm_transfer_amount_too_low");
        return;
      }
      
      // Success! Clean up and resolve
      const waiterKey = `${waiter.token.toLowerCase()}:${waiter.recipient.toLowerCase()}`;
      this.transferWaiters.delete(waiterKey);
      if (waiter.subscriptionId) {
        this.subscriptionToWaiter.delete(waiter.subscriptionId);
      }
      clearTimeout(waiter.timeoutId);
      
      const confirmTime = Date.now() - waiter.t0;
      log.info({ 
        token: waiter.token,
        amount: amount.toString(),
        txHash: logResult.transactionHash,
        confirmTime
      }, "evm_transfer_confirmed");
      
      waiter.resolve({
        txHash: logResult.transactionHash as `0x${string}`,
        amount,
        blockNumber: BigInt(logResult.blockNumber)
      });
    } catch (e: any) {
      log.warn({ err: e.message }, "evm_transfer_log_decode_error");
    }
  }

  /**
   * Check for Transfer events in recent blocks (fallback when logs subscription not supported)
   * Called on each newHeads notification
   * 
   * NOTE: We query multiple blocks because Alchemy has indexing lag - logs for a block
   * may not be available immediately when newHeads is received
   */
  private async checkTransferWaitersOnNewBlock(blockNumber: bigint): Promise<void> {
    if (this.transferWaiters.size === 0) return;
    
    // Query last 10 blocks to handle potential indexing lag
    const fromBlock = blockNumber > 10n ? blockNumber - 10n : 0n;
    
    // Group waiters by token for efficient batch querying
    const tokenWaiters = new Map<string, TransferWaiter[]>();
    for (const [key, waiter] of this.transferWaiters.entries()) {
      const tokenLower = waiter.token.toLowerCase();
      const existing = tokenWaiters.get(tokenLower) || [];
      existing.push(waiter);
      tokenWaiters.set(tokenLower, existing);
    }
    
    log.info({ 
      block: blockNumber.toString(), 
      fromBlock: fromBlock.toString(),
      waitersCount: this.transferWaiters.size,
      tokens: Array.from(tokenWaiters.keys())
    }, "evm_transfer_block_check");
    
    // Query logs for each token using NATIVE RPC (more reliable than Alchemy)
    for (const [tokenAddr, waiters] of tokenWaiters.entries()) {
      try {
        const fromBlockHex = `0x${fromBlock.toString(16)}`;
        const toBlockHex = `0x${blockNumber.toString(16)}`;
        const logs = await this.nativeRpcClient.request({
          method: 'eth_getLogs',
          params: [{
            address: tokenAddr,
            fromBlock: fromBlockHex,
            toBlock: toBlockHex,
            topics: [ERC20_TRANSFER_TOPIC]
          }]
        });
        
        const logsFound = logs?.length ?? 0;
        if (logsFound > 0) {
          log.info({ token: tokenAddr, fromBlock: fromBlockHex, toBlock: toBlockHex, logsFound }, "evm_transfer_logs_found");
        }
        
        if (!logs || !Array.isArray(logs) || logs.length === 0) continue;
        
        // Check each log against our waiters
        for (const logEntry of logs) {
          const toTopic = logEntry.topics?.[2];
          
          for (const waiter of waiters) {
            if (!toTopic) continue;
            
            const expectedRecipient = '0x' + waiter.recipient.slice(2).toLowerCase().padStart(64, '0');
            const matches = toTopic.toLowerCase() === expectedRecipient;
            
            if (matches) {
              log.info({
                token: tokenAddr,
                recipient: waiter.recipient,
                toTopic,
                expectedRecipient
              }, "evm_transfer_log_matched");
            }
            
            if (!matches) continue;
            
            // Found a matching Transfer
            this.handleTransferLog(waiter, logEntry);
          }
        }
      } catch (e: any) {
        log.warn({ err: e.message, token: tokenAddr, block: blockNumber.toString() }, "evm_block_logs_fetch_error");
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

  /**
   * Wait for a Transfer event to a specific recipient
   * Subscribes to logs BEFORE the transaction is sent for instant detection
   * Much faster than polling (~100ms vs 2-3s)
   */
  async waitForTransfer(opts: {
    token: `0x${string}`;
    recipient: `0x${string}`;
    minAmount: bigint;
    timeoutMs?: number;
  }): Promise<{ txHash: `0x${string}`; amount: bigint; blockNumber: bigint; confirmTime: number }> {
    const { token, recipient, minAmount, timeoutMs = 30000 } = opts;
    const t0 = Date.now();
    const waiterKey = `${token.toLowerCase()}:${recipient.toLowerCase()}`;
    
    // Check if WS is connected
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error("evm_ws_not_connected");
    }
    
    return new Promise((resolve, reject) => {
      const timeoutId = setTimeout(() => {
        const waiter = this.transferWaiters.get(waiterKey);
        if (waiter?.subscriptionId) {
          this.subscriptionToWaiter.delete(waiter.subscriptionId);
        }
        this.transferWaiters.delete(waiterKey);
        reject(new Error(`transfer_timeout: no Transfer to ${recipient} after ${timeoutMs}ms`));
      }, timeoutMs);
      
      const waiter: TransferWaiter = {
        token,
        recipient,
        minAmount,
        resolve: (result) => resolve({ ...result, confirmTime: Date.now() - t0 }),
        reject,
        t0,
        timeoutId,
      };
      
      this.transferWaiters.set(waiterKey, waiter);
      
      // Subscribe to Transfer events for this token to this recipient
      // topics[0] = Transfer signature, topics[2] = to (recipient, indexed)
      const recipientPadded = '0x' + recipient.slice(2).toLowerCase().padStart(64, '0');
      
      log.info({ token, recipient, minAmount: minAmount.toString(), waiterKey }, "evm_transfer_waiter_registered");
      
      this.ws!.send(JSON.stringify({
        jsonrpc: "2.0",
        id: Date.now(),
        method: "eth_subscribe",
        params: ["logs", { 
          address: token,
          topics: [ERC20_TRANSFER_TOPIC, null, recipientPadded]
        }]
      }));
    });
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

