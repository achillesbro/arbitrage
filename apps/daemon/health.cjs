#!/usr/bin/env node

const net = require("node:net");
const fs = require("fs");
const path = require("path");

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

let s;
if (tcpPort) {
  s = net.createConnection({ host: "127.0.0.1", port: tcpPort });
} else if (fs.existsSync(unixPath)) {
  s = net.createConnection(unixPath);
} else {
  console.error("ERR No IPC endpoint available (no socket file and no TCP port)");
  process.exit(1);
}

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
