import WebSocket from "ws";
import dns from "node:dns";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { WsSubscription, WsMessage, WsPostRequest, WsPostResponse } from "./types.js";

/**
 * Safe WS constructor:
 * - No custom `lookup` (avoids "Invalid IP address: undefined")
 * - IPv4-first can be set via env: NODE_OPTIONS="--dns-result-order=ipv4first"
 * - Optional public resolvers (harmless if local DNS is fine)
 * - Optional HTTPS proxy support via HTTPS_PROXY/HTTP_PROXY
 * - perMessageDeflate disabled, TCP no-delay enabled
 */
export function makeWs(url: string): WebSocket {
  // Optional: point Node's resolver to public DNS. If local DNS is fine, this is harmless.
  try {
    dns.setServers(["1.1.1.1", "8.8.8.8"]);
  } catch {}

  const proxy =
    (process.env.HTTPS_PROXY ||
      process.env.https_proxy ||
      process.env.HTTP_PROXY ||
      process.env.http_proxy ||
      "").trim();

  const agent = proxy ? new HttpsProxyAgent(proxy) : undefined;

  const ws = new WebSocket(url, {
    perMessageDeflate: false,
    handshakeTimeout: 8000,
    agent,
    // IMPORTANT: do NOT pass a custom `lookup` here.
  });

  ws.on("open", () => {
    // @ts-ignore: accessing underlying socket is common with `ws`
    try {
      const socket = (ws as any)._socket;
      if (socket && typeof socket.setNoDelay === "function") {
        socket.setNoDelay(true);
      }
    } catch {
      // Ignore if _socket not available
    }
  });

  return ws;
}

type SubscriptionKey = string;
type MessageHandler = (message: WsMessage) => void;
type PostResponseHandler = (response: WsPostResponse) => void;

export class CoreWebSocket {
  private ws: WebSocket | null = null;
  private url: string;
  private reconnectDelay = 1000; // Start at 1s
  private maxReconnectDelay = 30000; // Max 30s
  private reconnectTimer: NodeJS.Timeout | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private pongTimeout: NodeJS.Timeout | null = null;
  private pingInterval = 30000; // 30s
  private pongTimeoutMs = 10000; // 10s
  private isConnecting = false;
  private isConnected = false;
  private subscriptions = new Map<SubscriptionKey, WsSubscription>();
  private messageHandlers = new Set<MessageHandler>();
  private postRequestId = 0;
  private pendingPosts = new Map<number, PostResponseHandler>();
  private shouldReconnect = true;

  constructor(url: string) {
    this.url = url;
  }

  connect(): Promise<void> {
    if (this.isConnecting || (this.ws && this.ws.readyState === WebSocket.OPEN)) {
      return Promise.resolve();
    }

    return new Promise((resolve, reject) => {
      this.isConnecting = true;
      this.shouldReconnect = true;

      try {
        // Use makeWs factory for safe construction (no custom lookup)
        this.ws = makeWs(this.url);

        this.ws.on("open", () => {
          // Set TCP no-delay for lower latency
          // @ts-ignore - accessing internal socket is common with ws
          try {
            const socket = (this.ws as any)._socket;
            if (socket && typeof socket.setNoDelay === "function") {
              socket.setNoDelay(true);
            }
          } catch {
            // Ignore if _socket not available
          }
          
          this.isConnecting = false;
          this.isConnected = true;
          this.reconnectDelay = 1000; // Reset delay on successful connect
          this.startPing();
          this.resubscribeAll();
          resolve();
        });

        this.ws.on("message", (data: WebSocket.Data) => {
          try {
            const message = JSON.parse(data.toString()) as WsMessage;
            this.handleMessage(message);
          } catch (e) {
            // Use minimal logging for hot path
            if (process.env.LOG_LEVEL === "debug") {
              console.error("[ws] Failed to parse message:", e);
            }
          }
        });

        this.ws.on("error", (error: Error) => {
          // Minimal logging
          if (process.env.LOG_LEVEL === "debug") {
            console.error("[ws] WebSocket error:", error);
          }
          this.isConnecting = false;
          this.isConnected = false;
          if (this.ws?.readyState !== WebSocket.CONNECTING) {
            reject(error);
          }
        });

        this.ws.on("close", () => {
          this.isConnecting = false;
          this.isConnected = false;
          this.stopPing();
          this.cleanup();
          if (this.shouldReconnect) {
            this.scheduleReconnect();
          }
        });

        this.ws.on("pong", () => {
          if (this.pongTimeout) {
            clearTimeout(this.pongTimeout);
            this.pongTimeout = null;
          }
        });
      } catch (error) {
        this.isConnecting = false;
        reject(error);
      }
    });
  }

  private startPing(): void {
    this.stopPing();
    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        this.ws.ping();
        // Set pong timeout
        this.pongTimeout = setTimeout(() => {
          if (process.env.LOG_LEVEL === "debug") {
            console.warn("[ws] Pong timeout, closing connection");
          }
          this.ws?.close();
        }, this.pongTimeoutMs);
      }
    }, this.pingInterval);
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.pongTimeout) {
      clearTimeout(this.pongTimeout);
      this.pongTimeout = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) {
      return;
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (process.env.LOG_LEVEL === "debug") {
        console.log(`[ws] Reconnecting (delay: ${this.reconnectDelay}ms)`);
      }
      this.connect().catch((err) => {
        if (process.env.LOG_LEVEL === "debug") {
          console.error("[ws] Reconnect failed:", err);
        }
        // Exponential backoff
        this.reconnectDelay = Math.min(this.reconnectDelay * 2, this.maxReconnectDelay);
        this.scheduleReconnect();
      });
    }, this.reconnectDelay);
  }

  private resubscribeAll(): void {
    for (const sub of this.subscriptions.values()) {
      this.sendSubscribe(sub);
    }
  }

  private subscriptionKey(sub: WsSubscription): SubscriptionKey {
    return JSON.stringify(sub);
  }

  subscribe(subscription: WsSubscription): void {
    const key = this.subscriptionKey(subscription);
    if (this.subscriptions.has(key)) {
      return; // Already subscribed
    }

    this.subscriptions.set(key, subscription);

    if (this.isConnected && this.ws) {
      this.sendSubscribe(subscription);
    }
  }

  unsubscribe(subscription: WsSubscription): void {
    const key = this.subscriptionKey(subscription);
    if (!this.subscriptions.has(key)) {
      return;
    }

    this.subscriptions.delete(key);

    if (this.isConnected && this.ws) {
      this.sendUnsubscribe(subscription);
    }
  }

  private sendSubscribe(subscription: WsSubscription): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const message = {
      method: "subscribe",
      subscription
    };

    this.ws.send(JSON.stringify(message));
  }

  private sendUnsubscribe(subscription: WsSubscription): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const message = {
      method: "unsubscribe",
      subscription
    };

    this.ws.send(JSON.stringify(message));
  }

  post(body: Record<string, unknown>, signature?: string): Promise<WsPostResponse> {
    return new Promise((resolve, reject) => {
      if (!this.isConnected || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
        reject(new Error("WebSocket not connected"));
        return;
      }

      const id = ++this.postRequestId;
      const request: WsPostRequest = {
        method: "post",
        id,
        body: signature ? { ...body, signature } : body
      };

      const timeout = setTimeout(() => {
        this.pendingPosts.delete(id);
        reject(new Error("Post request timeout"));
      }, 30000); // 30s timeout

      this.pendingPosts.set(id, (response) => {
        clearTimeout(timeout);
        resolve(response);
      });

      this.ws.send(JSON.stringify(request));
    });
  }

  onMessage(handler: MessageHandler): () => void {
    this.messageHandlers.add(handler);
    return () => {
      this.messageHandlers.delete(handler);
    };
  }

  private handleMessage(message: WsMessage): void {
    // Handle post responses
    if (message.channel === "post" && "id" in message && typeof message.id === "number") {
      const handler = this.pendingPosts.get(message.id);
      if (handler) {
        this.pendingPosts.delete(message.id);
        handler(message as WsPostResponse);
        return;
      }
    }

    // Handle subscription responses
    if (message.channel === "subscriptionResponse") {
      // Subscription acknowledged, nothing to do
      return;
    }

    // Route to message handlers
    for (const handler of this.messageHandlers) {
      try {
        handler(message);
      } catch (e) {
        // Minimal logging for hot path
        if (process.env.LOG_LEVEL === "debug") {
          console.error("[ws] Message handler error:", e);
        }
      }
    }
  }

  private cleanup(): void {
    this.stopPing();
    // Reject pending posts
    for (const [id, handler] of this.pendingPosts.entries()) {
      handler({ channel: "post", id, error: "Connection closed" } as WsPostResponse);
    }
    this.pendingPosts.clear();
  }

  disconnect(): void {
    this.shouldReconnect = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.cleanup();
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.isConnected = false;
    this.isConnecting = false;
  }

  get connected(): boolean {
    return this.isConnected && this.ws?.readyState === WebSocket.OPEN;
  }
}
