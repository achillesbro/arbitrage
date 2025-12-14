import { CoreHttp } from "./http.js";
import type { CoreBalance, WsSpotClearinghouseStateMessage } from "./types.js";
import { TokenRegistry } from "./registry.js";
import { strToScaledBigInt } from "./utils.js";
import type { CoreWebSocket } from "./ws.js";
import type { DaemonClient } from "./daemonClient.js";

export class BalanceSvc {
  private balanceCache = new Map<string, Map<number, bigint>>(); // Map<user, Map<tokenId, total>>
  private balanceWaiters = new Map<string, Set<(delta: bigint) => void>>(); // Map<"user:tokenId", Set<resolvers>>
  private subscribedUser: string | null = null;

  constructor(
    private http: CoreHttp,
    private registry: TokenRegistry,
    private ws?: CoreWebSocket,
    private daemon?: DaemonClient
  ) {
    if (this.ws) {
      this.setupWebSocket();
    }
  }

  private setupWebSocket(): void {
    if (!this.ws) return;

    const walletAddress = process.env.WALLET_ADDRESS;
    if (!walletAddress) {
      console.warn("[BalanceSvc] WALLET_ADDRESS not set, skipping WebSocket subscription");
      return;
    }

    this.subscribedUser = walletAddress;

    // Subscribe to spotClearinghouseState
    this.ws.subscribe({
      type: "spotClearinghouseState",
      user: walletAddress
    });

    // Handle messages
    this.ws.onMessage((message) => {
      if (message.channel === "spotClearinghouseState" && message.data) {
        this.handleBalanceUpdate(message as WsSpotClearinghouseStateMessage);
      }
    });

    // Connect if not already connected
    if (!this.ws.connected) {
      this.ws.connect().catch((err) => {
        console.error("[BalanceSvc] WebSocket connect failed:", err);
      });
    }
  }

  private handleBalanceUpdate(message: WsSpotClearinghouseStateMessage): void {
    const data = message.data;
    if (!data || !Array.isArray(data.balances)) return;
    if (!this.subscribedUser) return;

    const user = this.subscribedUser;

    for (const balance of data.balances) {
      const tokenId = Number(balance.token);
      const meta = this.registry.getById(tokenId);
      const decimals = meta?.decimals ?? 6;
      const total = strToScaledBigInt(balance.total ?? "0", decimals);

      // Update cache
      if (!this.balanceCache.has(user)) {
        this.balanceCache.set(user, new Map());
      }
      const userCache = this.balanceCache.get(user)!;
      const prevTotal = userCache.get(tokenId) ?? 0n;
      userCache.set(tokenId, total);

      // Notify waiters
      const waiterKey = `${user}:${tokenId}`;
      const waiters = this.balanceWaiters.get(waiterKey);
      if (waiters && total > prevTotal) {
        const delta = total - prevTotal;
        for (const resolve of waiters) {
          resolve(delta);
        }
        waiters.clear();
      }
    }
  }

  async fetchAll(user: string): Promise<CoreBalance[]> {
    // Try daemon first (fastest path - no HTTP)
    if (this.daemon && this.daemon.isConnected) {
      try {
        const result = await this.daemon.getAllBalances(user);
        if (result && result.balances) {
          const balances: CoreBalance[] = [];
          // Convert daemon balances to CoreBalance format
          for (const [tokenIdStr, totalStr] of Object.entries(result.balances)) {
            const tokenId = Number(tokenIdStr);
            const total = BigInt(String(totalStr));
            const meta = this.registry.getById(tokenId);
            const decimals = meta?.decimals ?? 6;
            // Daemon only tracks total, estimate hold as 0
            const hold = 0n;
            const free = total - hold;
            
            // Update local cache
            if (!this.balanceCache.has(user)) {
              this.balanceCache.set(user, new Map());
            }
            this.balanceCache.get(user)!.set(tokenId, total);
            
            balances.push({
              tokenId,
              free,
              hold,
              total,
              symbol: meta?.symbol ?? String(tokenId),
              decimals
            });
          }
          if (balances.length > 0) {
            return balances;
          }
        }
      } catch (e) {
        // Fall through to cache/HTTP
        if (process.env.LOG_LEVEL === "debug") {
          console.warn("[BalanceSvc] Daemon getAllBalances failed, falling back:", e);
        }
      }
    }

    // Try cache first
    const userCache = this.balanceCache.get(user);
    if (userCache && userCache.size > 0) {
      const balances: CoreBalance[] = [];
      for (const [tokenId, total] of userCache.entries()) {
        const meta = this.registry.getById(tokenId);
        const decimals = meta?.decimals ?? 6;
        // For cache, we only have total, estimate hold as 0 (or could maintain separate cache)
        const hold = 0n; // We don't track hold in cache, would need to enhance
        const free = total - hold;
        balances.push({
          tokenId,
          free,
          hold,
          total,
          symbol: meta?.symbol ?? String(tokenId),
          decimals
        });
      }
      if (balances.length > 0) {
        return balances;
      }
    }

    // Fallback to HTTP
    const data = await this.http.info<any>({ type: "spotClearinghouseState", user });
    const balances: any[] = data?.balances ?? [];
    
    const result = balances.map(b => {
      const tokenIndex = Number(b.token);
      const meta = this.registry.getById(tokenIndex);
      const decimals = meta?.decimals ?? 6;
      const total = strToScaledBigInt(b.total ?? "0", decimals);
      const hold = strToScaledBigInt(b.hold ?? "0", decimals);
      const free = total - hold;
      
      // Update cache
      if (!this.balanceCache.has(user)) {
        this.balanceCache.set(user, new Map());
      }
      this.balanceCache.get(user)!.set(tokenIndex, total);
      
      return {
        tokenId: tokenIndex,
        free,
        hold,
        total,
        symbol: meta?.symbol ?? b.coin ?? String(tokenIndex),
        decimals
      };
    });

    return result;
  }

  async waitForBalanceIncrease(
    user: string,
    tokenId: number,
    minDelta: bigint,
    timeoutMs: number
  ): Promise<{ ok: boolean; delta: bigint }> {
    // Try daemon first
    if (this.daemon && this.daemon.isConnected) {
      try {
        const result = await this.daemon.call("waitForBalanceIncrease", {
          user,
          tokenId,
          minDelta: minDelta.toString(),
          timeoutMs
        });
        return {
          ok: result.ok,
          delta: BigInt(result.delta)
        };
      } catch (e) {
        // Fall through to WS/HTTP
        if (process.env.LOG_LEVEL === "debug") {
          console.warn("[BalanceSvc] Daemon waitForBalanceIncrease failed, falling back:", e);
        }
      }
    }

    // Check current balance
    const userCache = this.balanceCache.get(user);
    const currentBalance = userCache?.get(tokenId) ?? 0n;

    // If WebSocket available, wait for update
    if (this.ws && this.ws.connected) {
      return new Promise((resolve) => {
        const waiterKey = `${user}:${tokenId}`;
        if (!this.balanceWaiters.has(waiterKey)) {
          this.balanceWaiters.set(waiterKey, new Set());
        }
        const waiters = this.balanceWaiters.get(waiterKey)!;

        const timeout = setTimeout(() => {
          waiters.delete(resolver);
          const finalBalance = this.balanceCache.get(user)?.get(tokenId) ?? 0n;
          const delta = finalBalance - currentBalance;
          resolve({ ok: delta >= minDelta, delta });
        }, timeoutMs);

        const resolver = (delta: bigint) => {
          clearTimeout(timeout);
          waiters.delete(resolver);
          resolve({ ok: delta >= minDelta, delta });
        };

        waiters.add(resolver);
      });
    }

    // Fallback to HTTP polling
    const start = Date.now();
    let prevBalance = currentBalance;

    while (Date.now() - start < timeoutMs) {
      const balances = await this.fetchAll(user);
      const balance = balances.find(b => b.tokenId === tokenId);
      const nowBalance = balance?.total ?? 0n;
      const delta = nowBalance - prevBalance;

      if (delta >= minDelta) {
        return { ok: true, delta };
      }

      prevBalance = nowBalance;
      await new Promise(r => setTimeout(r, 500)); // 500ms polling for EVM→Core
    }

    const finalBalances = await this.fetchAll(user);
    const finalBalance = finalBalances.find(b => b.tokenId === tokenId)?.total ?? 0n;
    const finalDelta = finalBalance - currentBalance;
    return { ok: finalDelta >= minDelta, delta: finalDelta };
  }
}
