/**
 * WebSocket-based transaction confirmation
 * Uses newHeads subscription to detect when tx is mined
 * Much faster than HTTP polling (~100-300ms vs ~1-2s)
 */

import { createPublicClient, webSocket, http, type PublicClient, type Hash, type TransactionReceipt } from 'viem';

export interface WsConfirmOptions {
  wsUrl: string;
  httpUrl?: string; // Fallback for getTransactionReceipt
  timeoutMs?: number;
  maxBlocks?: number; // Give up after N blocks without confirmation
}

export interface WsConfirmResult {
  receipt: TransactionReceipt;
  confirmationTime: number;
  blocksWaited: number;
  method: 'ws' | 'http_fallback';
}

/**
 * Wait for transaction confirmation using WebSocket newHeads subscription
 * Falls back to HTTP polling if WS fails
 */
export async function waitForTxWs(
  hash: Hash,
  opts: WsConfirmOptions
): Promise<WsConfirmResult> {
  const { wsUrl, httpUrl, timeoutMs = 30_000, maxBlocks = 50 } = opts;
  const startTime = Date.now();
  
  // Create WS client for block subscription
  let wsClient: PublicClient | null = null;
  let httpClient: PublicClient | null = null;
  
  try {
    wsClient = createPublicClient({
      transport: webSocket(wsUrl, {
        timeout: 10_000,
        reconnect: false, // Don't reconnect for one-shot confirmation
      })
    });
    
    // Also create HTTP client for getTransactionReceipt calls
    httpClient = createPublicClient({
      transport: http(httpUrl || wsUrl.replace('wss://', 'https://').replace('/ws', ''))
    });
  } catch (e) {
    // WS connection failed, fall back to HTTP
    console.warn('[wsConfirm] WS connection failed, using HTTP fallback');
    return waitForTxHttp(hash, httpUrl || wsUrl, timeoutMs);
  }
  
  return new Promise<WsConfirmResult>((resolve, reject) => {
    let blocksWaited = 0;
    let unwatch: (() => void) | null = null;
    let timeoutId: NodeJS.Timeout | null = null;
    
    const cleanup = () => {
      if (unwatch) {
        try { unwatch(); } catch {}
        unwatch = null;
      }
      if (timeoutId) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
    };
    
    // Timeout handler
    timeoutId = setTimeout(() => {
      cleanup();
      reject(new Error(`tx_confirmation_timeout: ${hash} not confirmed after ${timeoutMs}ms`));
    }, timeoutMs);
    
    // Check if already mined (tx might have been mined before we subscribed)
    httpClient!.getTransactionReceipt({ hash }).then((receipt) => {
      if (receipt) {
        cleanup();
        resolve({
          receipt,
          confirmationTime: Date.now() - startTime,
          blocksWaited: 0,
          method: 'ws'
        });
      }
    }).catch(() => {
      // Not mined yet, continue with subscription
    });
    
    // Subscribe to new blocks
    try {
      unwatch = wsClient!.watchBlockNumber({
        onBlockNumber: async (blockNumber) => {
          blocksWaited++;
          
          // Check if tx is mined
          try {
            const receipt = await httpClient!.getTransactionReceipt({ hash });
            if (receipt) {
              cleanup();
              resolve({
                receipt,
                confirmationTime: Date.now() - startTime,
                blocksWaited,
                method: 'ws'
              });
            }
          } catch {
            // Not mined yet, continue watching
          }
          
          // Give up after maxBlocks
          if (blocksWaited >= maxBlocks) {
            cleanup();
            reject(new Error(`tx_not_mined: ${hash} not mined after ${maxBlocks} blocks`));
          }
        },
        onError: (error) => {
          console.warn('[wsConfirm] WS error, falling back to HTTP:', error.message);
          cleanup();
          // Fall back to HTTP polling
          waitForTxHttp(hash, httpUrl || wsUrl, timeoutMs - (Date.now() - startTime))
            .then(resolve)
            .catch(reject);
        }
      });
    } catch (e) {
      cleanup();
      // Fall back to HTTP polling
      waitForTxHttp(hash, httpUrl || wsUrl, timeoutMs - (Date.now() - startTime))
        .then(resolve)
        .catch(reject);
    }
  });
}

/**
 * HTTP fallback for transaction confirmation
 */
async function waitForTxHttp(
  hash: Hash,
  rpcUrl: string,
  timeoutMs: number
): Promise<WsConfirmResult> {
  const startTime = Date.now();
  const client = createPublicClient({
    transport: http(rpcUrl.replace('wss://', 'https://').replace('/ws', ''))
  });
  
  const receipt = await client.waitForTransactionReceipt({
    hash,
    timeout: timeoutMs,
    pollingInterval: 500
  });
  
  return {
    receipt,
    confirmationTime: Date.now() - startTime,
    blocksWaited: -1, // Unknown for HTTP
    method: 'http_fallback'
  };
}

/**
 * Create a reusable WS confirmation client
 * More efficient for multiple confirmations
 */
export class WsConfirmClient {
  private wsClient: PublicClient | null = null;
  private httpClient: PublicClient;
  private wsUrl: string;
  private httpUrl: string;
  private connected = false;
  
  constructor(wsUrl: string, httpUrl?: string) {
    this.wsUrl = wsUrl;
    this.httpUrl = httpUrl || wsUrl.replace('wss://', 'https://').replace('/ws', '');
    this.httpClient = createPublicClient({ transport: http(this.httpUrl) });
  }
  
  async connect(): Promise<void> {
    if (this.connected) return;
    
    try {
      this.wsClient = createPublicClient({
        transport: webSocket(this.wsUrl, {
          timeout: 10_000,
          reconnect: true,
        })
      });
      this.connected = true;
    } catch (e) {
      console.warn('[WsConfirmClient] WS connection failed:', (e as Error).message);
      this.connected = false;
    }
  }
  
  async waitForTx(hash: Hash, timeoutMs = 30_000): Promise<WsConfirmResult> {
    await this.connect();
    
    if (!this.wsClient || !this.connected) {
      // Fall back to HTTP
      return waitForTxHttp(hash, this.httpUrl, timeoutMs);
    }
    
    return waitForTxWs(hash, {
      wsUrl: this.wsUrl,
      httpUrl: this.httpUrl,
      timeoutMs
    });
  }
  
  disconnect(): void {
    this.connected = false;
    this.wsClient = null;
  }
}

