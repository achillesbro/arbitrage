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
import { startIpc } from "./ipcServer.js";
import { log } from "@arb/hypercore";

const user = (process.env.WALLET_ADDRESS ?? "").toLowerCase();
if (!user || !user.startsWith("0x")) {
  log.error({ env: "WALLET_ADDRESS" }, "WALLET_ADDRESS missing or invalid");
  process.exit(1);
}

const state = new DaemonState(user as `0x${string}`);

// IPC first (so CLI can reach health even if WS is down)
startIpc(state)
  .then((ipc) => {
    state.setIpcInfo(ipc);
    const proxyInUse = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
    log.info({ msg: "daemon_started", user, ipc, proxy: proxyInUse, url: "wss://api.hyperliquid.xyz/ws" });
  })
  .catch((e) => {
    log.error({ err: e }, "ipc_start_failed");
    // Continue anyway - daemon should still run
    state.setIpcInfo({ token: crypto.randomBytes(16).toString("hex") });
    const proxyInUse = !!(process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy);
    log.info({ msg: "daemon_started", user, ipc: { token: "generated" }, proxy: proxyInUse, url: "wss://api.hyperliquid.xyz/ws" });
  });

// Start WS connect loop (must not throw fatally)
state.start().catch((e) => {
  log.error({ err: e }, "daemon_start_error");
  // Don't exit - IPC should remain available
});

// Graceful shutdown
process.on("SIGINT", () => {
  log.info("daemon_shutting_down");
  process.exit(0);
});
process.on("SIGTERM", () => {
  log.info("daemon_shutting_down");
  process.exit(0);
});
