import { z } from "zod";

const Env = z.object({
  // Reuse existing EVM wallet/private key from root env via process.env
  // No new keys introduced. We only read them here if needed.
  NODE_ENV: z.string().optional(),
});

export type Network = "mainnet" | "testnet";

export function endpoints(net: Network) {
  // Keep configurable; default mainnet.
  const rest = "https://api.hyperliquid.xyz";
  const ws = "wss://api.hyperliquid.xyz/ws";
  return { rest, ws };
}
