/**
 * BlockClock - Event-driven block tick emitter with automatic fallback
 * 
 * Supports three modes with automatic fallback:
 * 1. WS eth_subscribe("newHeads") - best latency
 * 2. WS eth_subscribe("logs") - fallback when newHeads unavailable
 * 3. HTTP polling eth_blockNumber - final fallback
 */

import { createPublicClient, http, type PublicClient } from 'viem';
import type { Address } from '../dex/types.js';
import { WsRpcClient } from './wsRpcClient.js';

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export type BlockClockMode = 'ws_newHeads' | 'ws_logs' | 'http_poll';

export interface BlockTick {
  blockNumber: bigint;
  timestamp?: bigint;
  source: BlockClockMode;
  receivedAtMs: number;
  isReorg?: boolean;
  isDuplicate?: boolean;
}

export interface BlockClockOptions {
  wsUrl?: string;
  httpUrl: string;
  prefer?: BlockClockMode[];
  pollIntervalMs?: number;
  minEmitIntervalMs?: number;
  staleAfterMs?: number;
  logsFilter?: {
    address?: Address[];
    topics?: (`0x${string}` | `0x${string}`[])[];
  };
  emitReorgTicks?: boolean;
  emitDuplicates?: boolean;
  healthWindow?: number;
  log?: (obj: any, msg?: string) => void;
}

export interface BlockClockState {
  mode: BlockClockMode | null;
  lastTick: BlockTick | null;
  startedAt: number | null;
  errorsCount: number;
  ticksCount: number;
  isRunning: boolean;
  duplicatesCount: number;
  reorgSignalsCount: number;
  lastTickAtMs: number | null;
  lastBlockNumber: bigint | null;
  avgInterTickMs: number | null;
  minInterTickMs: number | null;
  maxInterTickMs: number | null;
}

// ═══════════════════════════════════════════════════════════════════════════════
// RAW WEBSOCKET JSON-RPC CLIENT
// ═══════════════════════════════════════════════════════════════════════════════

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

// WebSocket - works in browser and Node.js (if ws package or polyfill available)
// In Node.js, WebSocket may need to be imported from 'ws' or provided as a global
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

class RawWsClient {
  private ws: WsInstance | null = null;
  private url: string;
  private messageId = 1;
  private subscriptions = new Map<string, (data: any) => void>();
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 3;
  private reconnectDelay = 1000;
  private log?: (obj: any, msg?: string) => void;

  constructor(url: string, log?: (obj: any, msg?: string) => void) {
    this.url = url;
    this.log = log;
    
    // Check if WebSocket is available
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
          this.reconnectAttempts = 0;
          this.log?.({ url: this.url }, 'WS connected');
          resolve();
        };

        this.ws.onmessage = (event: { data: string | Buffer | ArrayBuffer }) => {
          try {
            const msg = JSON.parse(event.data as string) as JsonRpcResponse | JsonRpcSubscription;
            
            if ('method' in msg && msg.method === 'eth_subscription') {
              // Subscription notification
              const subId = msg.params.subscription;
              const handler = this.subscriptions.get(subId);
              if (handler) {
                handler(msg.params.result);
              }
            } else if ('id' in msg) {
              // Response to request
              // We don't handle responses here, subscriptions are async
            }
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
          
          // Auto-reconnect if we have active subscriptions
          if (this.subscriptions.size > 0 && this.reconnectAttempts < this.maxReconnectAttempts) {
            this.reconnectAttempts++;
            setTimeout(() => {
              this.connect().catch(() => {
                // Reconnect failed, subscriptions will be cleared
              });
            }, this.reconnectDelay * this.reconnectAttempts);
          }
        };
      } catch (e) {
        reject(e);
      }
    });
  }

  async subscribe(method: string, params: any[], onData: (data: any) => void): Promise<string> {
    const OPEN = 1; // WebSocket.OPEN
    if (!this.ws || this.ws.readyState !== OPEN) {
      await this.connect();
    }

    const id = this.messageId++;
    const request: JsonRpcRequest = {
      id,
      jsonrpc: '2.0',
      method: 'eth_subscribe',
      params: [method, ...params]
    };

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
    const OPEN = 1; // WebSocket.OPEN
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

// ═══════════════════════════════════════════════════════════════════════════════
// BLOCKCLOCK
// ═══════════════════════════════════════════════════════════════════════════════

export class BlockClock {
  private opts: Required<Omit<BlockClockOptions, 'wsUrl' | 'logsFilter' | 'log'>> & Pick<BlockClockOptions, 'wsUrl' | 'logsFilter' | 'log'>;
  private state: BlockClockState;
  private tickCallbacks: Set<(tick: BlockTick) => void> = new Set();
  
  // Mode-specific state
  private wsClient: WsRpcClient | null = null;
  private wsSubscriptionId: string | null = null;
  private httpClient: PublicClient | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private lastEmittedBlock: bigint | null = null;
  private lastEmitTime = 0;
  private lastTickTime = 0;
  private staleCheckTimer: NodeJS.Timeout | null = null;
  private logsPollTimer: NodeJS.Timeout | null = null;
  private currentModeIndex = 0;
  
  // Health metrics: ring buffer for inter-tick intervals
  private interTickBuffer: number[] = [];
  private healthWindow: number;

  constructor(opts: BlockClockOptions) {
    this.opts = {
      prefer: ['ws_newHeads', 'ws_logs', 'http_poll'],
      pollIntervalMs: 1000,
      minEmitIntervalMs: 50,
      staleAfterMs: 3000,
      emitReorgTicks: true,
      emitDuplicates: false,
      healthWindow: 20,
      ...opts
    };

    this.healthWindow = this.opts.healthWindow;

    this.state = {
      mode: null,
      lastTick: null,
      startedAt: null,
      errorsCount: 0,
      ticksCount: 0,
      isRunning: false,
      duplicatesCount: 0,
      reorgSignalsCount: 0,
      lastTickAtMs: null,
      lastBlockNumber: null,
      avgInterTickMs: null,
      minInterTickMs: null,
      maxInterTickMs: null
    };
  }

  onTick(callback: (tick: BlockTick) => void): () => void {
    this.tickCallbacks.add(callback);
    return () => {
      this.tickCallbacks.delete(callback);
    };
  }

  getState(): BlockClockState {
    return { ...this.state };
  }

  async start(): Promise<void> {
    if (this.state.isRunning) {
      return;
    }

    this.state.isRunning = true;
    this.state.startedAt = Date.now();
    this.currentModeIndex = 0;

    // Create HTTP client (always needed for fallback)
    this.httpClient = createPublicClient({
      transport: http(this.opts.httpUrl)
    });

    // Try modes in order
    await this.tryNextMode();
  }

  private async tryNextMode(): Promise<void> {
    if (!this.state.isRunning) {
      return;
    }

    const modes = this.opts.prefer;
    if (this.currentModeIndex >= modes.length) {
      this.opts.log?.({ modes: modes.length }, 'All modes exhausted, stopping');
      this.stop();
      return;
    }

    const mode = modes[this.currentModeIndex];
    this.opts.log?.({ mode, index: this.currentModeIndex }, 'Trying mode');

    try {
      if (mode === 'ws_newHeads' && this.opts.wsUrl) {
        await this.startWsNewHeads();
      } else if (mode === 'ws_logs' && this.opts.wsUrl) {
        await this.startWsLogs();
      } else if (mode === 'http_poll') {
        await this.startHttpPoll();
      } else {
        // Mode not available, skip
        this.currentModeIndex++;
        await this.tryNextMode();
        return;
      }

      // Mode started successfully, set up stale check
      this.setupStaleCheck();
    } catch (error) {
      this.opts.log?.({ mode, error: (error as Error).message }, 'Mode failed');
      this.state.errorsCount++;
      this.currentModeIndex++;
      await this.tryNextMode();
    }
  }

  private async startWsNewHeads(): Promise<void> {
    if (!this.opts.wsUrl) {
      throw new Error('wsUrl required for ws_newHeads');
    }

    this.wsClient = new WsRpcClient(this.opts.wsUrl, this.opts.log);
    await this.wsClient.connect();

    this.wsSubscriptionId = await this.wsClient.subscribe('newHeads', {}, (blockHeader: any) => {
      const blockNumber = BigInt(blockHeader.number || blockHeader.number);
      const timestamp = blockHeader.timestamp ? BigInt(blockHeader.timestamp) : undefined;
      
      this.handleTick({
        blockNumber,
        timestamp,
        source: 'ws_newHeads',
        receivedAtMs: Date.now()
      });
    });

    this.state.mode = 'ws_newHeads';
    this.opts.log?.({ subscriptionId: this.wsSubscriptionId }, 'ws_newHeads started');
  }

  private async startWsLogs(): Promise<void> {
    if (!this.opts.wsUrl) {
      throw new Error('wsUrl required for ws_logs');
    }

    this.wsClient = new WsRpcClient(this.opts.wsUrl, this.opts.log);
    await this.wsClient.connect();

    const filter = this.opts.logsFilter || {};
    const logFilter: any = {};
    
    if (filter.address && filter.address.length > 0) {
      logFilter.address = filter.address;
    }
    if (filter.topics && filter.topics.length > 0) {
      logFilter.topics = filter.topics;
    }

    let lastLogBlock: bigint | null = null;

    this.wsSubscriptionId = await this.wsClient.subscribe('logs', logFilter, (log: any) => {
      const blockNumber = BigInt(log.blockNumber || log.blockNumber);
      
      // Emit tick only when block number changes
      if (lastLogBlock === null || blockNumber > lastLogBlock) {
        lastLogBlock = blockNumber;
        this.handleTick({
          blockNumber,
          source: 'ws_logs',
          receivedAtMs: Date.now()
        });
      }
    });

    // Also run low-frequency HTTP poll as backup (every 1500ms) when no logs
    this.logsPollTimer = setInterval(async () => {
      if (this.lastTickTime && Date.now() - this.lastTickTime > this.opts.staleAfterMs) {
        try {
          const blockNumber = await this.httpClient!.getBlockNumber();
          if (lastLogBlock === null || blockNumber > lastLogBlock) {
            lastLogBlock = blockNumber;
            this.handleTick({
              blockNumber,
              source: 'ws_logs',
              receivedAtMs: Date.now()
            });
          }
        } catch (e) {
          // Poll failed, ignore
        }
      }
    }, 1500);

    this.state.mode = 'ws_logs';
    this.opts.log?.({ subscriptionId: this.wsSubscriptionId }, 'ws_logs started');
  }

  private async startHttpPoll(): Promise<void> {
    if (!this.httpClient) {
      this.httpClient = createPublicClient({
        transport: http(this.opts.httpUrl)
      });
    }

    let lastBlock: bigint | null = null;

    const poll = async () => {
      try {
        const blockNumber = await this.httpClient!.getBlockNumber();
        
        if (lastBlock === null || blockNumber > lastBlock) {
          lastBlock = blockNumber;
          this.handleTick({
            blockNumber,
            source: 'http_poll',
            receivedAtMs: Date.now()
          });
        }
      } catch (error) {
        this.opts.log?.({ error: (error as Error).message }, 'HTTP poll error');
        this.state.errorsCount++;
      }
    };

    // Poll immediately
    await poll();

    // Then poll on interval
    this.pollTimer = setInterval(poll, this.opts.pollIntervalMs);

    this.state.mode = 'http_poll';
    this.opts.log?.({ interval: this.opts.pollIntervalMs }, 'http_poll started');
  }

  private handleTick(tick: BlockTick): void {
    const now = Date.now();
    let shouldEmit = false;
    let isReorg = false;
    let isDuplicate = false;

    // Handle reorg/duplicate detection
    if (this.lastEmittedBlock !== null) {
      if (tick.blockNumber < this.lastEmittedBlock) {
        // Reorg: block number went backwards
        isReorg = true;
        this.state.reorgSignalsCount++;
        shouldEmit = this.opts.emitReorgTicks;
        if (shouldEmit) {
          tick.isReorg = true;
        }
      } else if (tick.blockNumber === this.lastEmittedBlock) {
        // Duplicate: same block number
        isDuplicate = true;
        this.state.duplicatesCount++;
        shouldEmit = this.opts.emitDuplicates;
        if (shouldEmit) {
          tick.isDuplicate = true;
        }
      } else {
        // Forward progress: block number increased
        shouldEmit = true;
      }
    } else {
      // First tick
      shouldEmit = true;
    }

    if (!shouldEmit) {
      return;
    }

    // Enforce min emit interval (only for forward ticks, not reorgs)
    if (!isReorg && now - this.lastEmitTime < this.opts.minEmitIntervalMs) {
      return;
    }

    // Update lastEmittedBlock only on forward progress (not reorgs)
    if (!isReorg) {
      this.lastEmittedBlock = tick.blockNumber;
    }

    this.lastEmitTime = now;
    this.lastTickTime = now;
    this.state.lastTick = tick;
    this.state.ticksCount++;

    // Update health metrics only for forward ticks (not reorgs or duplicates)
    if (!isReorg && !isDuplicate) {
      this.updateHealthMetrics(now);
      this.state.lastBlockNumber = tick.blockNumber;
    }

    // Emit to all callbacks
    for (const cb of this.tickCallbacks) {
      try {
        cb(tick);
      } catch (e) {
        this.opts.log?.({ error: e }, 'Tick callback error');
      }
    }
  }

  private updateHealthMetrics(nowMs: number): void {
    if (this.state.lastTickAtMs !== null) {
      const interTick = nowMs - this.state.lastTickAtMs;
      
      // Add to ring buffer
      this.interTickBuffer.push(interTick);
      if (this.interTickBuffer.length > this.healthWindow) {
        this.interTickBuffer.shift();
      }

      // Compute stats from buffer
      if (this.interTickBuffer.length > 0) {
        const sum = this.interTickBuffer.reduce((a, b) => a + b, 0);
        this.state.avgInterTickMs = sum / this.interTickBuffer.length;
        this.state.minInterTickMs = Math.min(...this.interTickBuffer);
        this.state.maxInterTickMs = Math.max(...this.interTickBuffer);
      }
    }

    // Update lastTickAtMs
    this.state.lastTickAtMs = nowMs;
  }

  private setupStaleCheck(): void {
    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
    }

    this.staleCheckTimer = setInterval(() => {
      if (!this.state.isRunning) {
        return;
      }

      const timeSinceLastTick = Date.now() - this.lastTickTime;
      if (timeSinceLastTick > this.opts.staleAfterMs) {
        this.opts.log?.({ 
          mode: this.state.mode, 
          staleFor: timeSinceLastTick 
        }, 'Mode stale, falling back');
        
        // Stop current mode and try next
        this.stopCurrentMode();
        this.currentModeIndex++;
        this.tryNextMode();
      }
    }, 1000);
  }

  private stopCurrentMode(): void {
    if (this.wsClient && this.wsSubscriptionId) {
      this.wsClient.unsubscribe(this.wsSubscriptionId).catch(() => {});
      this.wsSubscriptionId = null;
    }
    if (this.wsClient) {
      this.wsClient.close();
      this.wsClient = null;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.logsPollTimer) {
      clearInterval(this.logsPollTimer);
      this.logsPollTimer = null;
    }
  }

  stop(): void {
    if (!this.state.isRunning) {
      return;
    }

    this.state.isRunning = false;
    this.stopCurrentMode();

    if (this.staleCheckTimer) {
      clearInterval(this.staleCheckTimer);
      this.staleCheckTimer = null;
    }

    this.opts.log?.({ 
      ticks: this.state.ticksCount,
      errors: this.state.errorsCount 
    }, 'BlockClock stopped');
  }
}

