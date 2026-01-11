/**
 * WsRpcClient - Shared WebSocket JSON-RPC client for eth_subscribe
 * 
 * Used by BlockClock and PoolStateStore for consistent WS subscription handling
 */

interface JsonRpcRequest {
  id: number;
  jsonrpc: '2.0';
  method: string;
  params?: any[];
}

interface JsonRpcResponse {
  id: number;
  jsonrpc: '2.0';
  result?: any;
  error?: { code: number; message: string };
}

interface JsonRpcSubscription {
  method: 'eth_subscription';
  params: {
    subscription: string;
    result: any;
  };
}

interface WsInstance {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((event: any) => void) | null;
  onmessage: ((event: { data: string | Buffer | ArrayBuffer }) => void) | null;
  onerror: ((error: any) => void) | null;
  onclose: (() => void) | null;
  addEventListener?(event: string, handler: any): void;
  removeEventListener?(event: string, handler: any): void;
}

export class WsRpcClient {
  private ws: WsInstance | null = null;
  private url: string;
  private messageId = 1;
  private subscriptions = new Map<string, (data: any) => void>();
  private log?: (obj: any, msg?: string) => void;

  constructor(url: string, log?: (obj: any, msg?: string) => void) {
    this.url = url;
    this.log = log;
    
    if (typeof (globalThis as any).WebSocket === 'undefined') {
      throw new Error('WebSocket not available. In Node.js, you may need to install "ws" package or use a polyfill.');
    }
  }

  connect(): Promise<void> {
    return new Promise((resolve, reject) => {
      try {
        const WsConstructor = (globalThis as any).WebSocket;
        this.ws = new WsConstructor(this.url) as WsInstance;
        
        this.ws.onopen = () => {
          this.log?.({ url: this.url }, 'WS connected');
          resolve();
        };

        this.ws.onmessage = (event: { data: string | Buffer | ArrayBuffer }) => {
          try {
            const dataStr = typeof event.data === 'string' ? event.data : event.data.toString();
            const msg = JSON.parse(dataStr) as JsonRpcResponse | JsonRpcSubscription;
            
            // Handle subscription messages (eth_subscription)
            if ('method' in msg && msg.method === 'eth_subscription') {
              const subId = msg.params.subscription;
              const payload = msg.params.result;
              const handler = this.subscriptions.get(subId);
              if (handler) {
                handler(payload);
              } else {
                this.log?.({ subscriptionId: subId, subscriptionsCount: this.subscriptions.size }, 'Received eth_subscription but no handler found');
              }
            }
            // Note: Request responses (with id) are handled in subscribe/unsubscribe message handlers
          } catch (e) {
            this.log?.({ error: e }, 'WS message parse error');
          }
        };

        this.ws.onerror = (error: any) => {
          this.log?.({ error }, 'WS error');
          reject(error);
        };

        this.ws.onclose = () => {
          this.log?.({ url: this.url }, 'WS closed');
          this.ws = null;
        };
      } catch (e) {
        reject(e);
      }
    });
  }

  /**
   * Subscribe to eth_subscribe
   * @param method - Subscription method: 'newHeads' or 'logs'
   * @param filter - For 'logs': single filter object { address?: Address[], topics?: Hex[] }
   *                 For 'newHeads': empty array []
   * @param onData - Callback when subscription data arrives
   * @returns Subscription ID
   */
  async subscribe(method: string, filter: any, onData: (data: any) => void): Promise<string> {
    const OPEN = 1; // WebSocket.OPEN
    if (!this.ws || this.ws.readyState !== OPEN) {
      await this.connect();
    }

    const id = this.messageId++;
    
    // Build params: ["logs", filterObject] or ["newHeads"]
    // For logs: always include filter (even if empty {}) to match JSON-RPC spec
    const params: any[] = [method];
    if (method === 'logs') {
      // For logs, filter should be a single object (can be empty {})
      params.push(filter || {});
    } else if (method === 'newHeads') {
      // newHeads takes no additional params
    }

    const request: JsonRpcRequest = {
      id,
      jsonrpc: '2.0',
      method: 'eth_subscribe',
      params
    };

    this.log?.({ method, params, requestId: id }, 'Sending eth_subscribe request');

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Subscribe timeout'));
      }, 10000);

      const messageHandler = (event: { data: string | Buffer | ArrayBuffer }) => {
        try {
          const dataStr = typeof event.data === 'string' ? event.data : event.data.toString();
          const msg = JSON.parse(dataStr) as JsonRpcResponse;
          if (msg.id === id) {
            clearTimeout(timeout);
            const ws = this.ws;
            if (ws && ws.removeEventListener) {
              ws.removeEventListener('message', messageHandler as any);
            }
            
            if (msg.error) {
              reject(new Error(msg.error.message));
            } else {
              const subId = msg.result as string;
              this.subscriptions.set(subId, onData);
              resolve(subId);
            }
          }
        } catch (e) {
          // Not our message, ignore
        }
      };

      const ws = this.ws;
      if (ws && ws.addEventListener) {
        ws.addEventListener('message', messageHandler as any);
      }
      if (ws) {
        ws.send(JSON.stringify(request));
      }
    });
  }

  async unsubscribe(subscriptionId: string): Promise<void> {
    const OPEN = 1;
    if (!this.ws || this.ws.readyState !== OPEN) {
      return;
    }

    const id = this.messageId++;
    const request: JsonRpcRequest = {
      id,
      jsonrpc: '2.0',
      method: 'eth_unsubscribe',
      params: [subscriptionId]
    };

    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error('Unsubscribe timeout'));
      }, 5000);

      const messageHandler = (event: { data: string | Buffer | ArrayBuffer }) => {
        try {
          const dataStr = typeof event.data === 'string' ? event.data : event.data.toString();
          const msg = JSON.parse(dataStr) as JsonRpcResponse;
          if (msg.id === id) {
            clearTimeout(timeout);
            const ws = this.ws;
            if (ws && ws.removeEventListener) {
              ws.removeEventListener('message', messageHandler as any);
            }
            this.subscriptions.delete(subscriptionId);
            resolve();
          }
        } catch (e) {
          // Not our message, ignore
        }
      };

      const ws = this.ws;
      if (ws && ws.addEventListener) {
        ws.addEventListener('message', messageHandler as any);
      }
      if (ws) {
        ws.send(JSON.stringify(request));
      }
    });
  }

  close(): void {
    this.subscriptions.clear();
    if (this.ws) {
      try {
        const OPEN = 1;
        const CONNECTING = 0;
        if (this.ws.readyState === OPEN || this.ws.readyState === CONNECTING) {
          this.ws.close();
        }
      } catch (e) {
        // Ignore close errors
      }
      this.ws = null;
    }
  }
}

