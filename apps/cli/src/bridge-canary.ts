import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, "../../../.env") });

import process from "node:process";
import { createCoreBridgeAdapter } from "@amm-arb-bot/core";
import { createPublicClient, createWalletClient, http, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

function arg(k: string, d?: string) {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.split("=")[1] : d;
}

async function main() {
  const dir = arg("dir") as "core2evm" | "evm2core";
  const sym = arg("sym", "HYPE")!;
  const amt = arg("amt", sym === "HYPE" ? "0.1" : "0.1")!;
  const net = (arg("net", "mainnet") as "mainnet" | "testnet");
  const evmToken = arg("evmToken") as `0x${string}` | undefined;

  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;

  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) throw new Error("RPC or HYPEREVM_RPC_URL environment variable required for bridge");

  // Create EVM clients
  const chain = defineChain({
    id: 999,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } }
  });
  const account = privateKeyToAccount(pk);
  const evmPublic = createPublicClient({ chain, transport: http(rpc) });
  const evmWallet = createWalletClient({ chain, transport: http(rpc), account });

  const { bridge, registry } = createCoreBridgeAdapter(pk, net, rpc, evmPublic, evmWallet);

  await registry.load();

  if (dir === "core2evm") {
    console.log(`Bridging ${amt} ${sym} from Core to EVM (same EOA)...`);
    const r = await bridge.coreToEvm({ tokenSym: sym, amountHuman: amt });
    console.log("Core→EVM:", r);
  } else if (dir === "evm2core") {
    console.log(`Bridging ${amt} ${sym} from EVM to Core...`);
    const r = await bridge.evmToCore({ tokenSym: evmToken ? undefined : sym, evmToken, amountHuman: amt });
    console.log("EVM→Core:", r);
  } else {
    throw new Error("--dir=core2evm|evm2core required");
  }
}

main().catch(e => { console.error(e); process.exit(1); });
