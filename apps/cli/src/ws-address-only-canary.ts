#!/usr/bin/env tsx

/**
 * WS Address-Only Log Subscription Test
 * 
 * Tests that WS log subscriptions work with address-only filtering (no topics)
 * for a known active pool.
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { WsRpcClient } from '@amm-arb-bot/core';
import type { Address } from '@amm-arb-bot/core';

interface LogSample {
  blockNumber: string;
  transactionHash: string;
  logIndex: string;
  topic0: string;
}

async function main() {
  // Read env vars
  const wsUrl = process.env.HEVM_WS_URL || process.env.ALCHEMY_HYPEREVM_WS;
  if (!wsUrl) {
    console.error('Error: HEVM_WS_URL or ALCHEMY_HYPEREVM_WS must be set');
    process.exit(1);
  }

  const testPoolAddress = (process.env.TEST_POOL_ADDRESS || '0x6c9a33e3b592c0d65b3ba59355d5be0d38259285') as Address;
  const testDurationMs = parseInt(process.env.TEST_DURATION_MS || '20000', 10);
  const printSamples = parseInt(process.env.PRINT_SAMPLES || '5', 10);

  console.log('═'.repeat(60));
  console.log('WS Address-Only Log Subscription Test');
  console.log('═'.repeat(60));
  console.log(`Pool: ${testPoolAddress}`);
  console.log(`Duration: ${testDurationMs}ms`);
  console.log(`Samples to print: ${printSamples}`);
  console.log();

  // Connect WS
  const wsClient = new WsRpcClient(wsUrl, (obj: any, msg?: string) => {
    if (msg) {
      console.log(`[${msg}]`, obj);
    }
  });

  try {
    await wsClient.connect();
    console.log('[CONNECTED] WebSocket connected');
  } catch (e) {
    console.error('[ERROR] Failed to connect:', (e as Error).message);
    process.exit(1);
  }

  // Subscribe to logs with address-only filter
  let logCount = 0;
  const samples: LogSample[] = [];

  let subscriptionId: string | null = null;
  try {
    subscriptionId = await wsClient.subscribe('logs', {
      address: [testPoolAddress]
    }, (log: any) => {
      logCount++;
      
      // Store first N samples
      if (samples.length < printSamples) {
        samples.push({
          blockNumber: log.blockNumber || 'N/A',
          transactionHash: log.transactionHash || log.transactionHash || 'N/A',
          logIndex: log.logIndex || 'N/A',
          topic0: (log.topics && log.topics[0]) || 'N/A'
        });
      }
    });

    console.log(`[SUBSCRIBED] pool=${testPoolAddress.slice(0, 6)}…${testPoolAddress.slice(-4)} subId=${subscriptionId}`);
    console.log(`[WAITING] Collecting logs for ${testDurationMs}ms...`);
    console.log();

    // Wait for duration
    await new Promise(resolve => setTimeout(resolve, testDurationMs));

    // Unsubscribe
    if (subscriptionId) {
      await wsClient.unsubscribe(subscriptionId);
      console.log(`[UNSUBSCRIBED] subscriptionId=${subscriptionId}`);
    }

    // Close WS
    wsClient.close();

    // Print results
    console.log();
    console.log('═'.repeat(60));
    console.log('[RESULT]');
    console.log(`  durationMs: ${testDurationMs}`);
    console.log(`  count: ${logCount}`);
    console.log(`  samples: ${samples.length}`);
    console.log();

    if (logCount === 0) {
      console.log('⚠️  No logs received for address-filtered subscription.');
      console.log('   Next step: try subscribe logs {} and locally filter by address.');
      process.exit(1);
    }

    if (samples.length > 0) {
      console.log('Sample logs:');
      console.log('─'.repeat(60));
      samples.forEach((sample, idx) => {
        console.log(`[LOG] #${idx + 1}`);
        console.log(`  blockNumber: ${sample.blockNumber}`);
        console.log(`  transactionHash: ${sample.transactionHash}`);
        console.log(`  logIndex: ${sample.logIndex}`);
        console.log(`  topic0: ${sample.topic0}`);
        console.log();
      });
    }

    console.log('✅ Test completed successfully');
    process.exit(0);
  } catch (e) {
    console.error('[ERROR] Subscription failed:', (e as Error).message);
    if (subscriptionId) {
      try {
        await wsClient.unsubscribe(subscriptionId);
      } catch {
        // Ignore unsubscribe errors
      }
    }
    wsClient.close();
    process.exit(1);
  }
}

main().catch((e) => {
  console.error('Fatal error:', e);
  process.exit(1);
});

