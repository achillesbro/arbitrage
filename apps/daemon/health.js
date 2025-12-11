#!/usr/bin/env node

import net from "node:net";
import fs from "fs";
import path from "path";

const user = process.env.USER || "user";
const dir = `/tmp/hyperswap-${user}`;
const discFile = `${dir}/daemon.json`;

let token = process.env.HYPER_DAEMON_TOKEN;
let tcpPort = process.env.PORT ? Number(process.env.PORT) : null;
let unixPath = process.env.SOCK || `${dir}/core-ws.sock`;

try {
  const disc = JSON.parse(fs.readFileSync(discFile, "utf8"));
  if (!token) token = disc.token;
  if (!tcpPort) tcpPort = disc.port;
  if (disc.unixSocketPath) unixPath = disc.unixSocketPath;
} catch (e) {
  // Discovery file not found or invalid
}

const s = tcpPort
  ? net.createConnection({ host: "127.0.0.1", port: tcpPort })
  : net.createConnection(unixPath);

s.setNoDelay(true);

s.on("connect", () => {
  s.write(JSON.stringify({ id: "1", method: "health", token: token || "" }) + "\n");
});

s.on("data", (d) => {
  console.log(d.toString().trim());
  process.exit(0);
});

s.on("error", (e) => {
  console.error("ERR", e.message);
  process.exit(1);
});

setTimeout(() => {
  console.error("ERR timeout");
  process.exit(1);
}, 5000);
