#!/usr/bin/env tsx

/**
 * WHYPE Arbitrage Runner
 * 
 * Runs WhypeDetector on BlockClock ticks to detect and execute WHYPE arbitrage opportunities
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
import { BlockClock, PoolStateStore, WhypeDetector, loadAllTraits, WHYPE } from '@amm-arb-bot/core';
import type { PoolConfig, Address, WhypePoolInput } from '@amm-arb-bot/core';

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

interface WhypePool {
  address: `0x${string}`;
  family: 'univ3' | 'algebra' | 'univ2' | 'solidly';
  token0: `0x${string}`;
  token1: `0x${string}`;
  feeTier?: number;
  routerType?: string;
  router?: `0x${string}`;
  quoter?: `0x${string}`;
  profileKey?: string;
  deployer?: `0x${string}`;
  tvlUsd: number;
  volume24hUsd: number;
  isWhypeToken0: boolean;
  resolved: boolean;
  resolveError?: string;
}

async function main() {
  // Parse CLI arguments
  const args = process.argv.slice(2);
  const applyFlag = args.includes('--apply');
  
  // Get CLI args
  const getArg = (name: string, defaultValue: string): string => {
    const flag = `--${name}=`;
    const found = args.find(a => a.startsWith(flag));
    return found ? found.split('=')[1] : defaultValue;
  };
  
  // Load env
  const wsUrl = process.env.ALCHEMY_HYPEREVM_WS || process.env.HEVM_WS_URL;
  const httpUrl = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const arbContract = (process.env.ARB_CONTRACT || '0x5f46e958d073DDC0A426A65F4D8a0ee880E05bc7') as Address;
  const privateKey = process.env.PRIVATE_KEY;
  const whypeAddress = (getArg('whype', WHYPE) as Address).toLowerCase() as Address;
  const amountInStr = getArg('amountIn', '1.0'); // Default 1 WHYPE (legacy, not used in multi-size mode)
  const sizesStr = getArg('sizes', process.env.WHYPE_SIZES || ''); // Comma-separated sizes (default: "0.1,0.3,1,3,10")
  const minEdgeBpsScreen = parseInt(getArg('minEdgeScreenBps', '5'), 10);
  const minEdgeBpsConfirm = parseInt(getArg('minEdgeConfirmBps', '10'), 10);
  const refreshEveryBlocks = parseInt(getArg('refreshEveryBlocks', '20'), 10);
  const execBufferBps = parseInt(getArg('bufferBps', '10'), 10);
  const poolsFile = getArg('poolsFile', '.cache/whype-pools.json');
  const debugGroups = process.env.DEBUG_GROUPS === '1' || args.includes('--debug-groups');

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
  console.log('WHYPE Arbitrage Runner');
  console.log('═'.repeat(60));
  console.log(`WS URL: ${wsUrl}`);
  console.log(`HTTP URL: ${httpUrl}`);
  console.log(`Arb Contract: ${arbContract}`);
  console.log(`WHYPE: ${whypeAddress}`);
  // Parse sizes (default: [0.1, 0.3, 1, 3, 10] WHYPE)
  const sizesWei: bigint[] = sizesStr
    ? sizesStr.split(',').map(s => parseUnits(s.trim(), 18))
    : [parseUnits('0.1', 18), parseUnits('0.3', 18), parseUnits('1', 18), parseUnits('3', 18), parseUnits('10', 18)];
  const sizesDisplay = sizesWei.map(s => formatUnits(s, 18)).join(', ');

  console.log(`Amount In: ${amountInStr} WHYPE (legacy, multi-size screening active)`);
  console.log(`Sizes: [${sizesDisplay}] WHYPE`);
  console.log(`Screening: deterministic fees (no haircut)`);
  console.log(`Min Edge (Screen): ${minEdgeBpsScreen} bps`);
  console.log(`Min Edge (Confirm): ${minEdgeBpsConfirm} bps`);
  console.log(`Exec Buffer: ${execBufferBps} bps`);
  console.log(`Refresh Every: ${refreshEveryBlocks} blocks`);
  if (debugGroups) {
    console.log(`Debug Groups: enabled`);
  }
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

  // Load WHYPE pools from cache
  console.log(`Loading pools from ${poolsFile}...`);
  let whypePoolsData: { pools: WhypePool[] };
  try {
    const fileContent = readFileSync(poolsFile, 'utf-8');
    whypePoolsData = JSON.parse(fileContent);
  } catch (e: any) {
    throw new Error(`Failed to load pools file ${poolsFile}: ${e.message}. Run discover-whype-pools.ts first.`);
  }

  const whypePools = whypePoolsData.pools || [];
  console.log(`Loaded ${whypePools.length} WHYPE pools`);
  
  // Filter to resolved pools only
  const resolvedPools = whypePools.filter(p => p.resolved);
  console.log(`Resolved pools (router/quoter available): ${resolvedPools.length}`);
  
  if (resolvedPools.length === 0) {
    throw new Error('No resolved pools found. Run discover-whype-pools.ts to discover and resolve pools.');
  }

  // Build pool configs for PoolStateStore
  const poolConfigs: PoolConfig[] = resolvedPools.map((p) => {
    const traits = loadAllTraits().get(p.address.toLowerCase() as Address);
    return {
      pool: p.address,
      family: p.family === 'solidly' ? 'univ2' : p.family, // Map solidly to univ2 for now
      token0: p.token0,
      token1: p.token1,
      fee: p.family === 'univ3' ? p.feeTier : traits?.fee,
      tickSpacing: traits?.tickSpacing,
    };
  });

  console.log(`Building PoolStateStore configs for ${poolConfigs.length} pools...`);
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

  // Legacy amountIn (not used in multi-size mode, but kept for backward compatibility)
  const amountIn = parseUnits(amountInStr, 18);

  // Convert WHYPE pools to WhypeDetector input format
  const detectorPools: WhypePoolInput[] = resolvedPools.map((p) => ({
    address: p.address,
    family: p.family === 'solidly' ? 'univ2' : p.family,
    token0: p.token0,
    token1: p.token1,
    feeTier: p.family === 'univ3' ? p.feeTier : undefined,
    deployer: p.family === 'algebra' ? p.deployer : undefined,
    router: p.router,
    routerType: p.routerType,
    profileKey: p.profileKey,
  }));

  // Create WhypeDetector
  const detector = new WhypeDetector(
    detectorPools,
    store,
    publicClient,
    walletClient,
    arbContract,
    {
      whype: whypeAddress,
      amountIn, // Legacy, kept for backward compatibility
      sizesWei,
      minEdgeBpsScreen,
      minEdgeBpsConfirm,
      bufferBps: execBufferBps,
      debugGroups,
      log: (obj: any, msg?: string) => {
        if (msg) console.log(`[WhypeDetector ${msg}]`, obj);
      }
    }
  );

  // Subscribe to BlockClock ticks
  const unsubscribe = clock.onTick(async (tick) => {
    await detector.onBlockTick(tick);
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

  // Get startup summary
  const allStates = store.getAll();
  const poolsWithSnapshots = allStates.filter(s => 
    (s.kind === 'v3' || s.kind === 'algebra') && s.sqrtPriceX96 !== undefined
  ).length;
  const poolsWithFeeInfo = allStates.filter(s => 
    (s.kind === 'v3' || s.kind === 'algebra') && s.feePpm !== undefined
  ).length;

  console.log('═'.repeat(60));
  console.log('Startup Summary:');
  console.log(`  Pools Tracked: ${detectorPools.length}`);
  console.log(`  Pools with Snapshots: ${poolsWithSnapshots}`);
  console.log(`  Pools with Fee Info: ${poolsWithFeeInfo}`);
  console.log('═'.repeat(60));
  console.log();

  console.log('Initializing WhypeDetector...');
  console.log('WhypeDetector initialized.\n');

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
