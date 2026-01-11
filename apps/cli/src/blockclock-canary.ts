#!/usr/bin/env tsx

/**
 * BlockClock Canary - Test BlockClock implementation
 * 
 * Minimal canary that:
 * - Loads env for endpoints
 * - Constructs BlockClock
 * - Starts BlockClock
 * - Prints ticks + current mode
 * - Handles SIGINT cleanly
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { BlockClock } from '@amm-arb-bot/core';
import type { BlockTick } from '@amm-arb-bot/core';

async function main() {
  // Load endpoints from env
  const wsUrl = process.env.ALCHEMY_HEVM_WS || process.env.ALCHEMY_HYPEREVM_WS || process.env.WS_URL;
  const httpUrl = process.env.ALCHEMY_HEVM_HTTP || process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';

  if (!httpUrl) {
    throw new Error('HTTP RPC URL required. Set ALCHEMY_HEVM_HTTP, RPC, or HYPEREVM_RPC_URL');
  }

  console.log('═'.repeat(60));
  console.log('BlockClock Canary');
  console.log('═'.repeat(60));
  console.log(`WS URL: ${wsUrl || '(not provided, will use HTTP fallback)'}`);
  console.log(`HTTP URL: ${httpUrl}`);
  console.log('─'.repeat(60));
  console.log();

  // Build prefer list based on available endpoints
  const prefer: Array<'ws_newHeads' | 'ws_logs' | 'http_poll'> = [];
  if (wsUrl) {
    prefer.push('ws_newHeads');
    prefer.push('ws_logs');
  }
  prefer.push('http_poll');

  // Create BlockClock
  const clock = new BlockClock({
    wsUrl,
    httpUrl,
    prefer,
    pollIntervalMs: 1000,
    minEmitIntervalMs: 50,
    staleAfterMs: 3000,
    log: (obj, msg) => {
      if (msg) {
        console.log(`[${msg}]`, obj);
      } else {
        console.log('[BlockClock]', obj);
      }
    }
  });

  // Print ticks
  let tickCount = 0;
  clock.onTick((tick: BlockTick) => {
    tickCount++;
    const state = clock.getState();
    const timestampStr = tick.timestamp ? `timestamp=${tick.timestamp}` : '';
    
    // Build flags string
    const flags: string[] = [];
    if (tick.isReorg) flags.push('REORG');
    if (tick.isDuplicate) flags.push('DUP');
    const flagsStr = flags.length > 0 ? ` [${flags.join(',')}]` : '';
    
    console.log(
      `Block ${tick.blockNumber.toString().padStart(10)} | ` +
      `mode=${state.mode?.padEnd(12)} | ` +
      `source=${tick.source.padEnd(12)} | ` +
      `${timestampStr} | ` +
      `ticks=${state.ticksCount}${flagsStr}`
    );

    // Print health summary every 10 ticks
    if (tickCount % 10 === 0) {
      const timeSinceStart = state.startedAt ? Date.now() - state.startedAt : 0;
      const timeSinceLastTick = state.lastTickAtMs ? Date.now() - state.lastTickAtMs : null;
      const lastBlockStr = state.lastBlockNumber ? state.lastBlockNumber.toString() : 'N/A';
      
      console.log('─'.repeat(60));
      console.log('Health Summary:');
      console.log(`  Mode: ${state.mode || 'N/A'}`);
      console.log(`  Last Block: ${lastBlockStr}`);
      console.log(`  Time Since Start: ${timeSinceStart}ms`);
      console.log(`  Time Since Last Tick: ${timeSinceLastTick !== null ? `${timeSinceLastTick}ms` : 'N/A'}`);
      console.log(`  Avg Inter-Tick: ${state.avgInterTickMs !== null ? `${Math.round(state.avgInterTickMs)}ms` : 'N/A'}`);
      console.log(`  Min Inter-Tick: ${state.minInterTickMs !== null ? `${Math.round(state.minInterTickMs)}ms` : 'N/A'}`);
      console.log(`  Max Inter-Tick: ${state.maxInterTickMs !== null ? `${Math.round(state.maxInterTickMs)}ms` : 'N/A'}`);
      console.log(`  Reorg Signals: ${state.reorgSignalsCount}`);
      console.log(`  Duplicates: ${state.duplicatesCount}`);
      console.log(`  Errors: ${state.errorsCount}`);
      console.log('─'.repeat(60));
    }
  });

  // Handle SIGINT
  process.on('SIGINT', async () => {
    console.log('\n\n[SIGINT] Stopping BlockClock...');
    clock.stop();
    const state = clock.getState();
    console.log('═'.repeat(60));
    console.log('Final State:');
    console.log(`  Ticks: ${state.ticksCount}`);
    console.log(`  Errors: ${state.errorsCount}`);
    console.log(`  Reorg Signals: ${state.reorgSignalsCount}`);
    console.log(`  Duplicates: ${state.duplicatesCount}`);
    console.log(`  Avg Inter-Tick: ${state.avgInterTickMs !== null ? `${Math.round(state.avgInterTickMs)}ms` : 'N/A'}`);
    console.log(`  Min Inter-Tick: ${state.minInterTickMs !== null ? `${Math.round(state.minInterTickMs)}ms` : 'N/A'}`);
    console.log(`  Max Inter-Tick: ${state.maxInterTickMs !== null ? `${Math.round(state.maxInterTickMs)}ms` : 'N/A'}`);
    console.log('═'.repeat(60));
    process.exit(0);
  });

  // Start
  console.log('Starting BlockClock...\n');
  await clock.start();

  const state = clock.getState();
  console.log(`BlockClock started in mode: ${state.mode || 'none'}`);
  console.log('Waiting for block ticks...\n');
}

main().catch((e) => {
  console.error('Error:', e);
  process.exit(1);
});

