#!/usr/bin/env tsx

/**
 * PoolStateStore Canary - Test event-driven pool state tracking
 * 
 * Loads 7 KNTQ pools, warms up state, subscribes to logs, prints updates
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { readFileSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { PoolStateStore, BlockClock, loadAllTraits } from '@amm-arb-bot/core';
import type { PoolConfig, PoolState, PoolMetrics } from '@amm-arb-bot/core';
import type { Address } from '@amm-arb-bot/core';

interface KntqPoolJson {
  poolAddress: Address;
  baseToken: Address;
  quoteToken: Address;
  baseSymbol: string;
  quoteSymbol: string;
  dexId: string;
  tvlUsd: number;
  vol24hUsd: number;
}

function familyFromDexId(dexId: string): 'univ2' | 'univ3' | 'algebra' | 'unknown' {
  // Map dexId to family based on known DEX types
  if (dexId === 'prjx') return 'univ3';
  if (dexId === 'nest') return 'algebra';
  if (dexId === 'ramses') return 'univ3';
  if (dexId === 'hybra-finance') return 'univ3';
  if (dexId === 'ultrasolid') return 'univ3';
  if (dexId === 'kittenswap') return 'algebra';
  return 'unknown';
}

function buildPoolConfigs(): PoolConfig[] {
  // Load KNTQ pools
  const kntqPoolsData = JSON.parse(
    readFileSync('.cache/kntq-pools.json', 'utf-8')
  );
  const pools: KntqPoolJson[] = kntqPoolsData.pools;

  // Filter to safe pools (TVL > 10k, Vol24h > 5k) AND exclude Ramses (unsafe)
  const filtered = pools.filter(
    (p) => p.tvlUsd >= 10000 && p.vol24hUsd >= 5000 && p.dexId !== 'ramses'
  );

  // Load cached traits for metadata
  const allTraits = loadAllTraits();

  const configs: PoolConfig[] = [];

  for (const pool of filtered) {
    const poolLower = pool.poolAddress.toLowerCase() as Address;
    const traits = allTraits.get(poolLower);

    // Determine family
    let family: 'univ2' | 'univ3' | 'algebra' | 'unknown' = familyFromDexId(pool.dexId);
    
    // Override with cached traits if available
    if (traits) {
      if (traits.family === 'univ2') family = 'univ2';
      else if (traits.family === 'univ3') family = 'univ3';
      else if (traits.family === 'algebra') family = 'algebra';
    }

    // Hardcode variant for known pools (Hybra uses 6-field slot0)
    let variant: 'standard' | 'hybra' | undefined = undefined;
    if (pool.dexId === 'hybra-finance') {
      variant = 'hybra';
    }

    const config: PoolConfig = {
      pool: pool.poolAddress,
      family,
      token0: pool.baseToken,
      token1: pool.quoteToken,
      fee: traits?.fee,
      tickSpacing: traits?.tickSpacing,
      variant
    };

    configs.push(config);
  }

  return configs;
}

async function main() {
  // Load endpoints
  const wsUrl = process.env.ALCHEMY_HEVM_WS || process.env.ALCHEMY_HYPEREVM_WS || process.env.WS_URL;
  const httpUrl = process.env.ALCHEMY_HEVM_HTTP || process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';

  if (!wsUrl) {
    throw new Error('WS URL required. Set ALCHEMY_HEVM_WS or WS_URL');
  }
  if (!httpUrl) {
    throw new Error('HTTP RPC URL required. Set ALCHEMY_HEVM_HTTP, RPC, or HYPEREVM_RPC_URL');
  }

  console.log('═'.repeat(60));
  console.log('PoolStateStore Canary');
  console.log('═'.repeat(60));
  console.log(`WS URL: ${wsUrl}`);
  console.log(`HTTP URL: ${httpUrl}`);
  console.log('─'.repeat(60));
  console.log();

  // Build pool configs
  const poolConfigs = buildPoolConfigs();
  const expectedPools = 7;
  
  // Count by family
  const familyCounts = new Map<string, number>();
  poolConfigs.forEach(p => {
    familyCounts.set(p.family, (familyCounts.get(p.family) || 0) + 1);
  });
  
  console.log(`Loaded ${poolConfigs.length} pools (expected ${expectedPools}):`);
  poolConfigs.forEach((p, i) => {
    console.log(`  ${i + 1}. ${p.pool} (${p.family})`);
  });
  
  if (poolConfigs.length !== expectedPools) {
    console.log('\n⚠️  WARNING: Pool count mismatch!');
    console.log(`   Expected: ${expectedPools} pools`);
    console.log(`   Loaded: ${poolConfigs.length} pools`);
    
    // Load original JSON to see what was filtered out
    try {
      const kntqPoolsData = JSON.parse(
        readFileSync('.cache/kntq-pools.json', 'utf-8')
      );
      const allPools = kntqPoolsData.pools;
      const filtered = allPools.filter(
        (p: any) => p.tvlUsd >= 10000 && p.vol24hUsd >= 5000 && p.dexId !== 'ramses'
      );
      
      if (filtered.length !== poolConfigs.length) {
        console.log(`   Filtered (TVL>10k, Vol>5k, not Ramses): ${filtered.length}`);
        const loadedAddresses = new Set(poolConfigs.map(p => p.pool.toLowerCase()));
        const missing = filtered.filter((p: any) => !loadedAddresses.has(p.poolAddress.toLowerCase()));
        if (missing.length > 0) {
          console.log(`   Missing pools (filtered but not loaded):`);
          missing.forEach((p: any) => {
            console.log(`     - ${p.poolAddress} (${p.dexId}, TVL: $${p.tvlUsd}, Vol: $${p.vol24hUsd})`);
          });
        }
      }
    } catch (e) {
      console.log(`   Could not analyze missing pools: ${(e as Error).message}`);
    }
  }
  
  console.log('\nPer-family counts:');
  familyCounts.forEach((count, family) => {
    console.log(`  ${family}: ${count}`);
  });
  console.log();

  // Create BlockClock
  const clock = new BlockClock({
    wsUrl,
    httpUrl,
    prefer: ['ws_newHeads', 'http_poll'],
    pollIntervalMs: 1000,
    log: (obj, msg) => {
      if (msg) {
        console.log(`[BlockClock ${msg}]`, obj);
      }
    }
  });

  // Create store with BlockClock
  const smokeTest = process.env.POOLSTATE_SMOKE === '1';
  const store = new PoolStateStore({
    wsUrl,
    httpUrl,
    pools: poolConfigs,
    blockClock: clock,
    refreshMode: 'hybrid',
    refreshEveryBlocks: 20,
    refreshConcurrency: 3,
    refreshDebounceMs: 150,
    refreshCooldownMs: 1000,
    addressOnlyLogs: true,
    staleAfterMs: 3000,
    maxConcurrentCalls: 4,
    logMode: 'per_family',
    smokeLogs: smokeTest,
    log: (obj, msg) => {
      if (msg) {
        console.log(`[${msg}]`, obj);
      } else {
        console.log('[PoolStateStore]', obj);
      }
    }
  });

  // Print updates
  store.onUpdate((state: PoolState) => {
    const poolShort = `${state.pool.slice(0, 6)}…${state.pool.slice(-4)}`;
    let stateStr = '';
    
    if (state.kind === 'v2') {
      stateStr = `r0=${state.reserve0?.toString().slice(0, 10)}… r1=${state.reserve1?.toString().slice(0, 10)}…`;
    } else if (state.kind === 'v3') {
      stateStr = `sqrtP=${state.sqrtPriceX96?.toString().slice(0, 15)}… tick=${state.tick ?? 'N/A'}`;
    } else if (state.kind === 'algebra') {
      // Algebra: no tick (it's unreliable)
      stateStr = `sqrtP=${state.sqrtPriceX96?.toString().slice(0, 15)}…`;
    }

    console.log(
      `[POOL UPDATE] ${poolShort} kind=${state.kind} block=${state.blockNumber} ${stateStr} source=${state.source}`
    );
  });

  // Handle SIGINT
  process.on('SIGINT', async () => {
    console.log('\n\n[SIGINT] Stopping PoolStateStore...');
    store.stop();
    const state = store.getState();
    console.log('═'.repeat(60));
    console.log('Final State:');
    console.log(`  Pools Tracked: ${state.poolsTracked}`);
    console.log(`  Updates: ${state.updatesCount}`);
    console.log(`  Errors: ${state.errorsCount}`);
    console.log(`  WS Connected: ${state.wsConnected}`);
    console.log(`  Stale Pools: ${state.stalePools}`);
    console.log('═'.repeat(60));
    process.exit(0);
  });

  // Warmup
  console.log('Warming up pool states...');
  await store.warmup();
  console.log('Warmup complete.\n');

  // Start BlockClock
  console.log('Starting BlockClock...');
  await clock.start();
  console.log(`BlockClock started (mode: ${clock.getState().mode})\n`);

  // Start PoolStateStore
  console.log('Starting PoolStateStore...');
  await store.start();
  console.log('Waiting for updates...\n');

  // Heartbeat timer (every 5 seconds)
  const heartbeatInterval = setInterval(() => {
    const state = store.getState();
    const clockState = clock.getState();
    const now = new Date().toISOString();
    
    console.log('═'.repeat(60));
    console.log(`[HEARTBEAT] ${now}`);
    console.log(`BlockClock: mode=${clockState.mode} lastBlock=${clockState.lastBlockNumber?.toString() || 'N/A'} ticks=${clockState.ticksCount}`);
    console.log(`Totals: wsLogs=${state.totals.wsLogsTotal} wsUpd=${state.totals.wsDecodedUpdatesTotal} wsFail=${state.totals.wsDecodeFailuresTotal} refresh=${state.totals.refreshExecutedTotal} err=${state.totals.errorsCount}`);
    console.log(`Refresh: rounds=${state.refreshRoundsCount} blockTicks=${state.blockTicksCount}`);
    console.log('─'.repeat(60));
    
    // Print per-pool metrics
    for (const config of poolConfigs) {
      const metrics = store.getPoolMetrics(config.pool);
      if (!metrics) continue;
      
      const poolShort = `${config.pool.slice(0, 6)}…${config.pool.slice(-4)}`;
      const wsLogAgo = metrics.wsLogAgoMs !== undefined 
        ? `${metrics.wsLogAgoMs}ms` 
        : '—';
      const refreshAgo = metrics.refreshAgoMs !== undefined 
        ? `${Math.floor(metrics.refreshAgoMs / 1000)}s` 
        : '—';
      
      console.log(
        `[HB] ${poolShort} fam=${metrics.family} ` +
        `wsLogs=${metrics.wsLogsCount} refresh=${metrics.refreshExecutedCount} ` +
        `wsAgo=${wsLogAgo} refreshAgo=${refreshAgo} stale=${metrics.isStale}`
      );
    }
    
    console.log();
  }, 5000);

  // Update SIGINT handler to clear heartbeat
  process.removeAllListeners('SIGINT');
  process.on('SIGINT', async () => {
    clearInterval(heartbeatInterval);
    console.log('\n\n[SIGINT] Stopping...');
    store.stop();
    clock.stop();
    const state = store.getState();
    const clockState = clock.getState();
    console.log('═'.repeat(60));
    console.log('Final State:');
    console.log(`  Pools Tracked: ${state.poolsTracked}`);
    console.log(`  Updates: ${state.updatesCount}`);
    console.log(`  Errors: ${state.errorsCount}`);
    console.log(`  WS Connected: ${state.wsConnected}`);
    console.log(`  BlockClock: mode=${clockState.mode} ticks=${clockState.ticksCount}`);
    console.log(`  Refresh: rounds=${state.refreshRoundsCount} blockTicks=${state.blockTicksCount}`);
    console.log(`  Totals: wsLogs=${state.totals.wsLogsTotal} wsUpd=${state.totals.wsDecodedUpdatesTotal} refresh=${state.totals.refreshExecutedTotal}`);
    console.log('═'.repeat(60));
    process.exit(0);
  });
}

main().catch((e) => {
  console.error('Error:', e);
  process.exit(1);
});

