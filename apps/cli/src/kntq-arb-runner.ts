#!/usr/bin/env tsx

/**
 * KNTQ Arbitrage Runner
 * 
 * Runs ArbDetector on BlockClock ticks to detect and execute KNTQ arbitrage opportunities
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, parseUnits, formatUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { BlockClock, PoolStateStore, ArbDetector, loadAllTraits } from '@amm-arb-bot/core';
import type { PoolConfig, Address } from '@amm-arb-bot/core';
import { KNTQ_POOLS } from './config/kntqPools.js';

// KNTQ address
const KNTQ_ADDRESS = '0x000000000000780555bd0bca3791f89f9542c2d6' as Address;

// HyperEVM chain definition
const hyperevm = defineChain({
  id: 999,
  name: 'HyperEVM',
  network: 'hyperevm',
  nativeCurrency: {
    decimals: 18,
    name: 'HYPE',
    symbol: 'HYPE',
  },
  rpcUrls: {
    default: {
      http: [process.env.ALCHEMY_HYPEREVM_HTTP || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm'],
    },
  },
});



async function main() {
  // Parse CLI arguments
  const args = process.argv.slice(2);
  const applyFlag = args.includes('--apply');
  
  // Load env
  const wsUrl = process.env.ALCHEMY_HYPEREVM_WS || process.env.HEVM_WS_URL;
  const httpUrl = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const arbContract = (process.env.ARB_CONTRACT || '0x5f46e958d073DDC0A426A65F4D8a0ee880E05bc7') as Address;
  const privateKey = process.env.PRIVATE_KEY;
  const amountInStr = process.env.AMOUNT_IN || '1.0'; // Default 1 KNTQ (legacy, used as base)
  const sizesStr = process.env.SIZES; // Comma-separated sizes in KNTQ units (e.g., "1,10,100")
  const minEdgeBpsScreen = parseInt(process.env.MIN_EDGE_BPS_SCREEN || '5', 10);
  const minEdgeBpsConfirm = parseInt(process.env.MIN_EDGE_BPS_CONFIRM || '10', 10);
  const refreshEveryBlocks = parseInt(process.env.REFRESH_EVERY_BLOCKS || '20', 10);
  const execBufferBps = parseInt(process.env.EXEC_BUFFER_BPS || '10', 10);

  if (!wsUrl) {
    throw new Error('ALCHEMY_HYPEREVM_WS or HEVM_WS_URL required');
  }
  if (!httpUrl) {
    throw new Error('ALCHEMY_HYPEREVM_HTTP or HYPEREVM_RPC_URL required');
  }
  
  // Default to dry-run mode; require --apply flag for real execution
  const dryRun = !applyFlag;
  
  if (!dryRun && !privateKey) {
    throw new Error('PRIVATE_KEY required for execution (use --apply flag only when ready to execute real transactions)');
  }

  console.log('═'.repeat(60));
  console.log('KNTQ Arbitrage Runner');
  console.log('═'.repeat(60));
  console.log(`WS URL: ${wsUrl}`);
  console.log(`HTTP URL: ${httpUrl}`);
  console.log(`Arb Contract: ${arbContract}`);
  console.log(`Amount In: ${amountInStr} KNTQ`);
  console.log(`Min Edge (Screen): ${minEdgeBpsScreen} bps`);
  console.log(`Min Edge (Confirm): ${minEdgeBpsConfirm} bps`);
  console.log(`Exec Buffer: ${execBufferBps} bps`);
  console.log(`Refresh Every: ${refreshEveryBlocks} blocks`);
  if (dryRun) {
    console.log(`Mode: 🔍 DRY RUN (no execution) - use --apply flag to enable real transactions`);
  } else {
    console.log(`Mode: ⚡ LIVE (will execute real transactions)`);
    if (!privateKey) {
      throw new Error('PRIVATE_KEY must be set in environment when using --apply flag');
    }
  }
  console.log('─'.repeat(60));
  console.log();

  // Build pool configs for PoolStateStore (from static list)
  const poolConfigs: PoolConfig[] = KNTQ_POOLS.map((p) => {
    const traits = loadAllTraits().get(p.address.toLowerCase() as Address);
    return {
      pool: p.address,
      family: p.family,
      token0: p.token0,
      token1: p.token1,
      fee: p.family === 'univ3' ? p.fee : traits?.fee,
      tickSpacing: traits?.tickSpacing,
      variant: p.address.toLowerCase() === '0x92d2fe69377ecb777e1149422ea6398031a5b179' ? 'hybra' : undefined,
    };
  });

  console.log(`Loaded ${poolConfigs.length} pools for PoolStateStore`);
  poolConfigs.forEach((p, i) => {
    console.log(`  ${i + 1}. ${p.pool} (${p.family})`);
  });
  console.log();

  // Create clients
  const publicClient = createPublicClient({
    chain: hyperevm,
    transport: http(httpUrl)
  });

  // Only create walletClient if not in dry-run mode
  let walletClient: ReturnType<typeof createWalletClient> | undefined;
  if (!dryRun && privateKey) {
    const account = privateKeyToAccount(privateKey as `0x${string}`);
    walletClient = createWalletClient({
      chain: hyperevm,
      transport: http(httpUrl),
      account
    });
  }

  // Create BlockClock
  const clock = new BlockClock({
    wsUrl,
    httpUrl,
    prefer: ['ws_newHeads', 'http_poll'],
    pollIntervalMs: 1000,
    log: (obj, msg) => {
      if (msg) console.log(`[BlockClock ${msg}]`, obj);
    }
  });

  // Create PoolStateStore
  const store = new PoolStateStore({
    wsUrl,
    httpUrl,
    pools: poolConfigs,
    blockClock: clock,
    refreshMode: 'hybrid',
    refreshEveryBlocks,
    refreshConcurrency: 3,
    refreshDebounceMs: 150,
    refreshCooldownMs: 1000,
    addressOnlyLogs: true,
    log: (obj, msg) => {
      if (msg) console.log(`[PoolState ${msg}]`, obj);
    }
  });

  // Parse sizes for multi-size screening
  let sizes: bigint[] | undefined;
  if (sizesStr) {
    sizes = sizesStr.split(',').map(s => parseUnits(s.trim(), 18));
  }
  // Default: [1, 10, 100] KNTQ if not specified
  // Note: amountIn is still used as the base/legacy value, but sizes override it

  // Create ArbDetector with static pool list
  const amountIn = parseUnits(amountInStr, 18); // KNTQ has 18 decimals (legacy, sizes override)
  const detector = new ArbDetector({
    kntqAddress: KNTQ_ADDRESS,
    pools: KNTQ_POOLS.map((p) => ({
      address: p.address,
      family: p.family,
      token0: p.token0,
      token1: p.token1,
      fee: p.family === 'univ3' ? p.fee : undefined,
      deployer: p.family === 'algebra' ? p.deployer : undefined,
      router: p.router,
      routerType: p.routerType,
    })),
    poolStateStore: store,
    publicClient,
    walletClient,
    arbContract,
    amountIn, // Legacy, but sizes will be used if provided
    sizes, // Multi-size screening
    minEdgeBpsScreen,
    minEdgeBpsConfirm,
    minProfitAbs: 0n, // Will be computed from profitKeepPpm
    topKScreen: 3,
    maxConfirmPerBlock: 1,
    allowMultiPerBlock: false,
    profitKeepPpm: 800000, // 80%
    execBufferBps,
    log: (obj, msg) => {
      if (msg) console.log(`[ArbDetector ${msg}]`, obj);
    }
  });

  // Subscribe to BlockClock ticks
  const unsubscribe = clock.onTick(async (tick) => {
    await detector.handleTick(tick);
  });

  // Handle SIGINT
  process.on('SIGINT', async () => {
    console.log('\n\n[SIGINT] Stopping...');
    unsubscribe();
    store.stop();
    clock.stop();
    
    const state = detector.getState();
    console.log('═'.repeat(60));
    console.log('Final Stats:');
    console.log(`  Ticks Processed: ${state.ticksProcessed}`);
    console.log(`  Candidates Screened: ${state.candidatesScreened}`);
    console.log(`  Candidates Confirmed: ${state.candidatesConfirmed}`);
    console.log(`  Txs Submitted: ${state.txsSubmitted}`);
    console.log(`  Errors: ${state.errorsCount}`);
    console.log('═'.repeat(60));
    process.exit(0);
  });

  // Warmup and start
  console.log('Warming up pool states...');
  await store.warmup();
  console.log('Warmup complete.\n');

  console.log('Initializing ArbDetector...');
  // ArbDetector is initialized in constructor (no async needed)
  console.log('ArbDetector initialized.\n');

  console.log('Starting BlockClock...');
  await clock.start();
  console.log(`BlockClock started (mode: ${clock.getState().mode})\n`);

  console.log('Starting PoolStateStore...');
  await store.start();
  console.log('PoolStateStore started.\n');

  console.log('═'.repeat(60));
  console.log('Arbitrage detector running...');
  console.log('Press Ctrl+C to stop');
  console.log('═'.repeat(60));
  console.log();
}

main().catch((e) => {
  console.error('Error:', e);
  process.exit(1);
});

