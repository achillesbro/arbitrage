#!/usr/bin/env tsx

import { config } from "dotenv";
import { resolve as resolvePath, dirname } from "path";
import { fileURLToPath } from "url";

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolvePath(__dirname, "../../../.env") });

import crypto from "node:crypto";
import { DaemonState } from "./state.js";
import { EvmWsState } from "./evmWsState.js";
import { startIpc } from "./ipcServer.js";
import { log } from "@arb/hypercore";
import { startReactiveArb } from "./reactive-arb.js";

const user = (process.env.WALLET_ADDRESS ?? "").toLowerCase();
if (!user || !user.startsWith("0x")) {
  log.error({ env: "WALLET_ADDRESS" }, "WALLET_ADDRESS missing or invalid");
  process.exit(1);
}

// EVM WS config (Alchemy HyperEVM)
const ALCHEMY_WS = process.env.ALCHEMY_HYPEREVM_WS || "";
const ALCHEMY_HTTP = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || "";

const state = new DaemonState(user as `0x${string}`);

// EVM WS state (optional - only if Alchemy config present)
let evmWsState: EvmWsState | null = null;
if (ALCHEMY_WS && ALCHEMY_HTTP) {
  evmWsState = new EvmWsState(ALCHEMY_WS, ALCHEMY_HTTP);
  log.info({ ws: ALCHEMY_WS.substring(0, 50) + "..." }, "evm_ws_configured");
} else {
  log.warn("evm_ws_not_configured: ALCHEMY_HYPEREVM_WS or ALCHEMY_HYPEREVM_HTTP missing");
}

// IPC first (so CLI can reach health even if WS is down)
startIpc(state, evmWsState)
  .then((ipc) => {
    state.setIpcInfo(ipc);
    const proxyInUse = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
    log.info({ msg: "daemon_started", user, ipc, proxy: proxyInUse, url: "wss://api.hyperliquid.xyz/ws", evmWs: !!evmWsState });
  })
  .catch((e) => {
    log.error({ err: e }, "ipc_start_failed");
    // Continue anyway - daemon should still run
    state.setIpcInfo({ token: crypto.randomBytes(16).toString("hex") });
    const proxyInUse = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
    log.info({ msg: "daemon_started", user, ipc: { token: "generated" }, proxy: proxyInUse, url: "wss://api.hyperliquid.xyz/ws", evmWs: !!evmWsState });
  });

// Start Core WS connect loop (must not throw fatally)
state.start().catch((e) => {
  log.error({ err: e }, "daemon_start_error");
  // Don't exit - IPC should remain available
});

// Start EVM WS connect loop (if configured)
if (evmWsState) {
  evmWsState.start().catch((e) => {
    log.error({ err: e }, "evm_ws_start_error");
  });

  // Reactive arbitrage loop (optional)
  startReactiveArb(evmWsState).catch((e) => {
    log.error({ err: e }, "reactive_arb_start_error");
  });
}

// Graceful shutdown
process.on("SIGINT", () => {
  log.info("daemon_shutting_down");
  process.exit(0);
});
process.on("SIGTERM", () => {
  log.info("daemon_shutting_down");
  process.exit(0);
});
