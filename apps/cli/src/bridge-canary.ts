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
import { DaemonClient, CoreEvmBridge, TokenRegistry, BalanceSvc, CoreHttp, endpoints, CoreWebSocket } from "@arb/hypercore";

const USE_DAEMON = process.env.USE_DAEMON !== 'false'; // Default to true
const USE_WS = process.env.USE_WS !== 'false'; // Default to true

function arg(k: string, d?: string) {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.split("=")[1] : d;
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

async function main() {
  const totalStart = Date.now();
  const timings: Record<string, number> = {};

  console.log('═'.repeat(60));
  console.log('Bridge Canary - Core ↔ EVM Bridge Testing');
  console.log('═'.repeat(60));

  const dir = arg("dir") as "core2evm" | "evm2core";
  const sym = arg("sym", "HYPE")!;
  const amt = arg("amt", sym === "HYPE" ? "0.1" : "0.1")!;
  const net = (arg("net", "mainnet") as "mainnet" | "testnet");
  const evmToken = arg("evmToken") as `0x${string}` | undefined;

  if (!dir) {
    console.log(`
Usage:
  npx tsx src/bridge-canary.ts --dir=core2evm --sym=HYPE --amt=0.1
  npx tsx src/bridge-canary.ts --dir=evm2core --sym=PURR --amt=1

Options:
  --dir=core2evm|evm2core    Bridge direction (required)
  --sym=SYMBOL               Token symbol (default: HYPE)
  --amt=AMOUNT               Amount to bridge (default: 0.1)
  --net=mainnet|testnet      Network (default: mainnet)
  --evmToken=0x...           EVM token address (alternative to sym)

Environment:
  USE_DAEMON=true/false      Use daemon for faster confirmation (default: true)
  USE_WS=true/false          Use WebSocket for Core balance updates (default: true)
`);
    process.exit(1);
  }

  const PRIV = process.env.PRIVATE_KEY || process.env.WALLET_PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!PRIV) throw new Error("Missing PRIVATE KEY env");
  const pk: `0x${string}` = (PRIV.startsWith("0x") ? PRIV : `0x${PRIV}`) as `0x${string}`;

  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) throw new Error("RPC or HYPEREVM_RPC_URL environment variable required for bridge");

  // Connect daemon early (non-blocking)
  let daemon: DaemonClient | null = null;
  const daemonConnectStart = Date.now();
  if (USE_DAEMON) {
    try {
      daemon = new DaemonClient();
      await daemon.connect();
      timings.daemonConnect = Date.now() - daemonConnectStart;
      console.log(`✅ Daemon connected (${formatDuration(timings.daemonConnect)})`);
    } catch (e: any) {
      console.log(`⚠️  Daemon not available: ${e.message}`);
      console.log('   Will use HTTP fallback');
    }
  }

  // Create EVM clients
  const clientSetupStart = Date.now();
  const chain = defineChain({
    id: 999,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } }
  });
  const account = privateKeyToAccount(pk);
  const evmPublic = createPublicClient({ chain, transport: http(rpc) });
  const evmWallet = createWalletClient({ chain, transport: http(rpc), account });
  timings.clientSetup = Date.now() - clientSetupStart;
  console.log(`[TIMING] Client setup: ${formatDuration(timings.clientSetup)}`);

  // Create bridge with daemon support (no Core WS for Core→EVM)
  const bridgeSetupStart = Date.now();
  const { rest, ws: wsUrl } = endpoints(net);
  const httpInfo = new CoreHttp(`${rest}/info`, `${rest}/exchange`);
  const registry = new TokenRegistry(httpInfo);
  
  // For Core→EVM: Skip Core WebSocket (not needed), use daemon's EVM WS instead
  // For EVM→Core: Use Core WebSocket for balance updates
  let coreWs: CoreWebSocket | undefined;
  if (USE_WS && dir === "evm2core") {
    try {
      coreWs = new CoreWebSocket(wsUrl);
      await coreWs.connect();
      console.log(`✅ Core WebSocket connected`);
    } catch (e: any) {
      console.log(`⚠️  Core WebSocket not available: ${e.message}`);
    }
  } else if (dir === "core2evm") {
    console.log(`ℹ️  Core WebSocket skipped (not needed for Core→EVM)`);
  }
  
  const balanceSvc = new BalanceSvc(httpInfo, registry, coreWs, daemon ?? undefined);
  const bridgeInstance = new CoreEvmBridge(
    account, 
    net, 
    registry, 
    httpInfo, 
    balanceSvc, 
    rpc, 
    evmPublic, 
    evmWallet,
    daemon ?? undefined  // Pass daemon for EVM WS settlement
  );
  
  timings.bridgeSetup = Date.now() - bridgeSetupStart;
  console.log(`[TIMING] Bridge setup: ${formatDuration(timings.bridgeSetup)}`);

  // Load registry (with daemon fallback → cache fallback → HTTP)
  const registryLoadStart = Date.now();
  const registrySource = await registry.loadWithDaemon(daemon ?? undefined);
  timings.registryLoad = Date.now() - registryLoadStart;
  console.log(`[TIMING] Registry load: ${formatDuration(timings.registryLoad)} (source: ${registrySource})`);

  console.log('\n' + '─'.repeat(60));
  console.log(`Direction: ${dir === 'core2evm' ? 'Core → EVM' : 'EVM → Core'}`);
  console.log(`Token: ${sym}`);
  console.log(`Amount: ${amt}`);
  console.log(`Network: ${net}`);
  console.log(`Using daemon: ${daemon ? 'Yes' : 'No'}`);
  console.log(`Using Core WS: ${coreWs?.connected ? 'Yes' : 'No'}`);
  console.log(`Registry source: ${registrySource}`);
  console.log('─'.repeat(60));

  // Execute bridge operation
  const bridgeStart = Date.now();
  let result: any;

  if (dir === "core2evm") {
    console.log(`\n🚀 Bridging ${amt} ${sym} from Core to EVM...`);
    result = await bridgeInstance.coreToEvm({ tokenSym: sym, amountHuman: amt });
  } else if (dir === "evm2core") {
    console.log(`\n🚀 Bridging ${amt} ${sym} from EVM to Core...`);
    result = await bridgeInstance.evmToCore({ tokenSym: evmToken ? undefined : sym, evmToken, amountHuman: amt });
  } else {
    throw new Error("--dir=core2evm|evm2core required");
  }
  
  timings.bridgeOperation = Date.now() - bridgeStart;
  
  // Cleanup
  if (daemon) {
    daemon.disconnect();
  }
  if (coreWs) {
    coreWs.disconnect();
  }

  // Print results
  console.log('\n' + '═'.repeat(60));
  console.log('BRIDGE RESULT');
  console.log('═'.repeat(60));
  console.log(`Status: ✅ SUCCESS`);
  console.log(`Tx Hash: ${result.txHash || 'N/A'}`);
  console.log(`Note: ${result.note || 'N/A'}`);
  console.log(`Time: ${formatDuration(timings.bridgeOperation)}`);

  // Print timing summary
  const totalTime = Date.now() - totalStart;
  console.log('\n[TIMING SUMMARY]');
  console.log('─'.repeat(50));
  for (const [step, ms] of Object.entries(timings)) {
    const pct = ((ms / totalTime) * 100).toFixed(1);
    console.log(`  ${step.padEnd(20)} ${formatDuration(ms).padStart(8)} (${pct}%)`);
  }
  console.log('─'.repeat(50));
  console.log(`  ${'TOTAL'.padEnd(20)} ${formatDuration(totalTime).padStart(8)}`);
  console.log('═'.repeat(60));
}

main().catch(e => { console.error(e); process.exit(1); });
