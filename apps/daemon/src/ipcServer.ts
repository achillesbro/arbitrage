import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import crypto from "node:crypto";
import { v4 as uuid } from "uuid";
import { DaemonState } from "./state.js";
import { EvmWsState } from "./evmWsState.js";
import { log } from "@arb/hypercore";

export type IpcEnv = {
  unixSocketPath?: string;
  tcpPort?: number;
  token: string;
};

export async function startIpc(state: DaemonState, evmWsState?: EvmWsState | null): Promise<IpcEnv> {
  const user = process.env.USER || "user";
  const dir = `/tmp/hyperswap-${user}`;
  
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e: any) {
    log.warn({ err: e, dir }, "ipc_dir_create_failed");
  }

  const token =
    process.env.HYPER_DAEMON_TOKEN ||
    crypto.randomBytes(16).toString("hex");

  // Attempt UNIX first
  const unixSocketPath = `${dir}/core-ws.sock`;
  let unixFailed = false;
  
  try {
    try {
      if (fs.existsSync(unixSocketPath)) {
        fs.unlinkSync(unixSocketPath);
      }
    } catch {}
    
    const unixServer = createServer(state, token, evmWsState);
    
    unixServer.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "EADDRINUSE" || err.code === "EACCES" || err.code === "EPERM") {
        log.warn({ event: "ipc_unix_fail", err: err.message, path: unixSocketPath });
        unixFailed = true;
        unixServer.close();
        // Fall through to TCP - will be handled below
      } else {
        log.error({ err }, "ipc_unix_server_error");
        unixFailed = true;
        unixServer.close();
      }
    });
    
    unixServer.listen(unixSocketPath, () => {
      try {
        fs.chmodSync(unixSocketPath, 0o600);
      } catch {}
      log.info({ event: "ipc_listen_unix", path: unixSocketPath });
    });
    
    // Wait a bit to see if listen succeeds or errors
    await new Promise((resolve) => setTimeout(resolve, 100));
    
    if (!unixFailed) {
      writeDiscovery({ unixSocketPath, token, dir });
      return { unixSocketPath, token };
    } else {
      unixServer.close();
    }
  } catch (e: any) {
    log.warn({ event: "ipc_unix_fail", err: e?.message });
    unixFailed = true;
  }

  // TCP fallback
  let port = Number(process.env.HYPER_DAEMON_PORT || 59731);
  for (let i = 0; i < 10; i++) {
    let tcpFailed = false;
    let tcpSuccess = false;
    let tcpErrorCode: string | null = null;
    
    try {
      const tcpServer = createServer(state, token, evmWsState);
      
      tcpServer.on("error", (err: NodeJS.ErrnoException) => {
        tcpErrorCode = err.code || null;
        if (err.code === "EADDRINUSE") {
          // Try next port
          tcpFailed = true;
          tcpServer.close();
          return;
        }
        log.error({ err, port }, "ipc_tcp_server_error");
        tcpFailed = true;
        tcpServer.close();
      });
      
      tcpServer.on("listening", () => {
        tcpSuccess = true;
        log.info({ event: "ipc_listen_tcp", host: "127.0.0.1", port });
      });
      
      tcpServer.listen({ host: "127.0.0.1", port });
      
      // Wait to see if listen succeeds or fails
      await new Promise((resolve) => setTimeout(resolve, 300));
      
      if (tcpSuccess && !tcpFailed) {
        writeDiscovery({ tcpPort: port, token, dir });
        return { tcpPort: port, token };
      } else if (tcpFailed) {
        tcpServer.close();
        if (tcpErrorCode === "EADDRINUSE") {
          port++;
          continue;
        } else {
          // Other error (EPERM, etc.) - try next port anyway
          port++;
          continue;
        }
      }
    } catch (e: any) {
      if (String(e?.message || "").includes("EADDRINUSE")) {
        port++;
        continue;
      }
      log.warn({ event: "ipc_tcp_fail", err: e?.message, port });
      port++;
      continue;
    }
  }

  // If both failed, still return token so health can report, but no endpoint.
  writeDiscovery({ token, dir });
  return { token };
}

function writeDiscovery(opts: { unixSocketPath?: string; tcpPort?: number; token: string; dir: string }) {
  const file = `${opts.dir}/daemon.json`;
  const payload = {
    host: "127.0.0.1",
    unixSocketPath: opts.unixSocketPath,
    port: opts.tcpPort,
    token: opts.token,
  };
  try {
    fs.writeFileSync(file, JSON.stringify(payload, null, 2), { mode: 0o600 });
  } catch (e: any) {
    log.warn({ err: e }, "discovery_write_failed");
  }
}

function createServer(state: DaemonState, token: string, evmWsState?: EvmWsState | null) {
  const server = net.createServer((socket) => {
    socket.setNoDelay(true);
    let buf = "";

    socket.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let idx;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (!line.trim()) continue;
        handleLine(line, socket, state, token, evmWsState).catch((e) => {
          log.error({ err: e }, "ipc_line_handler_error");
        });
      }
    });

    socket.on("error", (err) => {
      if (process.env.LOG_LEVEL === "debug") {
        log.warn({ err }, "ipc_socket_error");
      }
    });
  });

  return server;
}

function reply(socket: net.Socket, id: string, ok: boolean, payload: any): void {
  const response = ok
    ? JSON.stringify({ id, ok: true, result: payload })
    : JSON.stringify({ id, ok: false, error: String(payload) });
  socket.write(response + "\n");
}

async function handleLine(line: string, socket: net.Socket, state: DaemonState, token: string, evmWsState?: EvmWsState | null): Promise<void> {
  let req: any;
  try {
    req = JSON.parse(line);
  } catch {
    return;
  }

  const id = req.id ?? uuid();

  // Simple auth: require token field
  if (token && req.token !== token) {
    return reply(socket, id, false, "unauthorized");
  }

  try {
    switch (req.method) {
      case "health": {
        const coreHealth = state.health();
        const evmHealth = evmWsState?.health() ?? null;
        return reply(socket, id, true, { core: coreHealth, evm: evmHealth });
      }

      // ==================== EVM WS Methods ====================
      
      case "evmHealth": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        return reply(socket, id, true, evmWsState.health());
      }

      case "evmWaitForTx": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const { hash, timeoutMs } = req.params ?? {};
        if (!hash) {
          return reply(socket, id, false, "missing_hash");
        }
        evmWsState.waitForTx(hash as `0x${string}`, Number(timeoutMs) || 30000)
          .then((result) => reply(socket, id, true, {
            receipt: {
              blockNumber: result.receipt.blockNumber.toString(),
              transactionHash: result.receipt.transactionHash,
              status: result.receipt.status,
              gasUsed: result.receipt.gasUsed.toString(),
            },
            confirmTime: result.confirmTime,
          }))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "evmGetGasPrice": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const gasData = evmWsState.getCachedGasPrice();
        if (!gasData) {
          return reply(socket, id, false, "gas_price_not_available");
        }
        return reply(socket, id, true, {
          baseFee: gasData.baseFee.toString(),
          gasPrice: gasData.gasPrice.toString(),
          age: gasData.age,
        });
      }

      case "evmGetNextNonce": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const { address } = req.params ?? {};
        if (!address) {
          return reply(socket, id, false, "missing_address");
        }
        evmWsState.getNextNonce(address as `0x${string}`)
          .then((nonce) => reply(socket, id, true, { nonce }))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "evmMarkTxSent": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const { address } = req.params ?? {};
        if (!address) {
          return reply(socket, id, false, "missing_address");
        }
        evmWsState.markTxSent(address as `0x${string}`);
        return reply(socket, id, true, { ok: true });
      }

      case "evmMarkTxConfirmed": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const { address, confirmedNonce } = req.params ?? {};
        if (!address || confirmedNonce === undefined) {
          return reply(socket, id, false, "missing_params");
        }
        evmWsState.markTxConfirmed(address as `0x${string}`, Number(confirmedNonce));
        return reply(socket, id, true, { ok: true });
      }

      case "evmResetNonce": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const { address } = req.params ?? {};
        if (!address) {
          return reply(socket, id, false, "missing_address");
        }
        evmWsState.resetNonceCache(address as `0x${string}`);
        return reply(socket, id, true, { ok: true });
      }

      case "evmWaitForTransfer": {
        if (!evmWsState) {
          return reply(socket, id, false, "evm_ws_not_configured");
        }
        const { token, recipient, minAmount, timeoutMs } = req.params ?? {};
        if (!token || !recipient || !minAmount) {
          return reply(socket, id, false, "missing_params: token, recipient, minAmount required");
        }
        evmWsState.waitForTransfer({
          token: token as `0x${string}`,
          recipient: recipient as `0x${string}`,
          minAmount: BigInt(minAmount),
          timeoutMs: Number(timeoutMs) || 30000
        })
          .then((result) => reply(socket, id, true, {
            txHash: result.txHash,
            amount: result.amount.toString(),
            blockNumber: result.blockNumber.toString(),
            confirmTime: result.confirmTime,
          }))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      // ==================== Core Methods ====================

      case "getBestBidAsk": {
        const { coinId } = req.params ?? {};
        const r = (state as any).getBestBidAsk?.(String(coinId));
        if (!r) {
          return reply(socket, id, false, "not_found");
        }
        // Convert bid/ask to bidPx/askPx for compatibility
        return reply(socket, id, true, { bidPx: r.bid, askPx: r.ask, midPx: (r.bid + r.ask) / 2 });
      }

      case "metaInfo": {
        return reply(socket, id, true, (state as any).metaInfo?.());
      }

      case "getSpotMeta": {
        const meta = (state as any).getSpotMeta?.();
        if (!meta) {
          return reply(socket, id, false, "meta_not_ready");
        }
        return reply(socket, id, true, meta);
      }

      case "getTokenId": {
        const { symbol } = req.params ?? {};
        return reply(socket, id, true, (state as any).getTokenId?.(String(symbol)));
      }

      case "getPairIndex": {
        const { base, quote } = req.params ?? {};
        return reply(socket, id, true, (state as any).getPairIndex?.(String(base), String(quote)));
      }

      case "getDecimals": {
        const { tokenId } = req.params ?? {};
        return reply(socket, id, true, (state as any).getDecimals?.(Number(tokenId)));
      }

      case "findTokens": {
        const { q } = req.params ?? {};
        return reply(socket, id, true, (state as any).findTokens?.(String(q)));
      }

      case "getBBOForPair": {
        const { base, quote } = req.params ?? {};
        (state as any)
          .getBBOForPair?.(String(base), String(quote))
          .then((r: any) => reply(socket, id, true, r))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "waitFill": {
        const { orderId, timeoutMs } = req.params ?? {};
        (state as any)
          .waitFill?.(Number(orderId), Number(timeoutMs) || 60000)
          .then((r: any) => reply(socket, id, true, r))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "waitForBalanceIncrease": {
        const { user, tokenId, minDelta, timeoutMs } = req.params ?? {};
        (state as any)
          .waitForBalanceIncrease?.(String(user), Number(tokenId), BigInt(minDelta ?? 0), Number(timeoutMs) || 120000)
          .then((result: { ok: boolean; delta: bigint }) => reply(socket, id, true, { ok: result.ok, delta: result.delta.toString() }))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "waitForSpotTransfer": {
        const { token, recipient, minAmount, timeoutMs } = req.params ?? {};
        if (!token || !recipient) {
          return reply(socket, id, false, "missing required params: token, recipient");
        }
        (state as any)
          .waitForSpotTransfer?.(String(token), String(recipient), Number(minAmount ?? 0), Number(timeoutMs) || 30000)
          .then((result: { ok: boolean; amount: number; hash?: string }) => reply(socket, id, true, result))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "getBalance": {
        const { user, tokenId } = req.params ?? {};
        if (!user || tokenId === undefined) {
          return reply(socket, id, false, "missing required params");
        }
        const balance = (state as any).getBalance?.(String(user), Number(tokenId));
        if (balance === null || balance === undefined) {
          return reply(socket, id, false, "not_found");
        }
        return reply(socket, id, true, { balance: balance.toString() });
      }

      case "getAllBalances": {
        const { user } = req.params ?? {};
        if (!user) {
          return reply(socket, id, false, "missing user param");
        }
        const balances = (state as any).getAllBalances?.(String(user));
        if (!balances) {
          return reply(socket, id, false, "not_found");
        }
        // Convert Map to object for JSON serialization
        const result: Record<string, string> = {};
        for (const [tokenId, balance] of balances.entries()) {
          result[String(tokenId)] = balance.toString();
        }
        return reply(socket, id, true, { balances: result });
      }

      case "subscribeL2Book": {
        const { coinId } = req.params ?? {};
        if (!coinId) {
          return reply(socket, id, false, "missing coinId");
        }
        state.subscribeL2Book(coinId);
        return reply(socket, id, true, { subscribed: true });
      }

      case "unsubscribeL2Book": {
        const { coinId } = req.params ?? {};
        if (!coinId) {
          return reply(socket, id, false, "missing coinId");
        }
        state.unsubscribeL2Book(coinId);
        return reply(socket, id, true, { unsubscribed: true });
      }

      case "placeOrder": {
        const { signedPayload, mode } = req.params ?? {};
        if (!signedPayload || !signedPayload.action || typeof signedPayload.nonce !== "number" || !signedPayload.signature) {
          return reply(socket, id, false, "unsigned_payload");
        }
        (state as any).placeOrderWS?.(signedPayload, mode || "auto")
          .then((r: any) => reply(socket, id, true, r))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "placeAndWaitFill": {
        const { signedPayload, timeoutMs, graceMs } = req.params ?? {};
        if (!signedPayload || !signedPayload.action || typeof signedPayload.nonce !== "number" || !signedPayload.signature) {
          return reply(socket, id, false, "unsigned_payload");
        }
        (state as any).placeAndWaitFill?.(signedPayload, Number(timeoutMs) || 60000, Number(graceMs) || 250)
          .then((r: any) => reply(socket, id, true, r))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "status": {
        const { orderId } = req.params ?? {};
        (state as any).status?.(Number(orderId))
          .then((r: any) => reply(socket, id, true, r))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      case "cancelOrder": {
        const { signedPayload } = req.params ?? {};
        (state as any).cancelOrder?.(signedPayload)
          .then((r: any) => reply(socket, id, true, r))
          .catch((e: any) => reply(socket, id, false, e?.message ?? String(e)));
        return;
      }

      default:
        return reply(socket, id, false, "unknown_method");
    }
  } catch (e: any) {
    log.error({ err: e, method: req.method }, "ipc_handler_error");
    return reply(socket, id, false, e.message ?? String(e));
  }
}
