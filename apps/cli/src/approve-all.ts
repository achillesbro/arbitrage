#!/usr/bin/env tsx

/**
 * One-time approval tool:
 * - Approves (arb contract -> routers) for a token set with infinite allowance.
 *
 * This assumes:
 * - You are the owner of the SimpleArbitrage contract
 * - Routers are already whitelisted (batchApprove only approves whitelisted routers)
 *
 * Usage:
 *   ARB_CONTRACT=0x... PRIVATE_KEY=0x... npx tsx apps/cli/src/approve-all.ts --run
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, defineChain, http, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getAllRouterAddresses } from '@amm-arb-bot/core';

const CACHE_DIR = resolve(__dirname, '../../../.cache');
const META_CACHE = resolve(CACHE_DIR, 'pool-metadata.json');

const ARB_ABI = [
  {
    type: 'function',
    name: 'batchApprove',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'tokens', type: 'address[]' },
      { name: 'routers', type: 'address[]' },
    ],
    outputs: [],
  },
] as const;

function hasFlag(k: string): boolean {
  return process.argv.includes(`--${k}`);
}

function arg(k: string, d?: string): string | undefined {
  const a = process.argv.find((x) => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
}

function chunk<T>(xs: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += size) out.push(xs.slice(i, i + size));
  return out;
}

function loadTokensFromMeta(): Address[] {
  if (!existsSync(META_CACHE)) throw new Error(`missing_file: ${META_CACHE} (run cache-pools.ts first)`);
  const meta = JSON.parse(readFileSync(META_CACHE, 'utf8')) as Array<{ token0: string; token1: string }>;
  const set = new Set<string>();
  for (const m of meta) {
    set.add(m.token0.toLowerCase());
    set.add(m.token1.toLowerCase());
  }
  // Always include WHYPE
  set.add('0x5555555555555555555555555555555555555555');
  return [...set] as Address[];
}

async function main() {
  if (!hasFlag('run') && !hasFlag('dry-run')) {
    console.log(`
Usage:
  npx tsx apps/cli/src/approve-all.ts --dry-run
  npx tsx apps/cli/src/approve-all.ts --run

Options:
  --tokenChunk=5      # number of tokens per tx (default 5)
  --routerChunk=6     # number of routers per tx (default 6)
`);
    process.exit(1);
  }

  const arbContract = (process.env.ARB_CONTRACT || process.env.ARB_CONTRACT_ADDRESS || process.env.SIMPLE_ARBITRAGE_ADDRESS) as Address | undefined;
  if (!arbContract) throw new Error('ARB_CONTRACT required');

  const pk = process.env.PRIVATE_KEY || process.env.PK;
  if (!pk) throw new Error('PRIVATE_KEY required');

  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });

  const account = privateKeyToAccount(pk as `0x${string}`);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const walletClient = createWalletClient({ account, chain, transport: http(rpc) });

  const routers = getAllRouterAddresses().map((a) => a.toLowerCase() as Address);
  const tokens = loadTokensFromMeta();

  console.log(`arbContract: ${arbContract}`);
  console.log(`routers: ${routers.length}`);
  console.log(`tokens: ${tokens.length}`);

  if (hasFlag('dry-run')) {
    const tokenChunk = Number(arg('tokenChunk', '5'));
    const routerChunk = Number(arg('routerChunk', '6'));
    const tokenBatches = chunk(tokens, Math.max(1, tokenChunk));
    const routerBatches = chunk(routers, Math.max(1, routerChunk));
    console.log(`dry-run: would call batchApprove in ${tokenBatches.length * routerBatches.length} txs (${tokenChunk} tokens × ${routerChunk} routers per tx)`);
    return;
  }

  // HyperEVM has small blocks (~3M gas). Chunk to avoid "exceeds block gas limit".
  const tokenChunk = Number(arg('tokenChunk', '5'));
  const routerChunk = Number(arg('routerChunk', '6'));
  const tokenBatches = chunk(tokens, Math.max(1, tokenChunk));
  const routerBatches = chunk(routers, Math.max(1, routerChunk));

  console.log(`approvals: ${tokens.length} tokens × ${routers.length} routers = ${tokens.length * routers.length}`);
  console.log(`batching: ${tokenChunk} tokens × ${routerChunk} routers per tx => ${tokenBatches.length * routerBatches.length} txs`);

  let idx = 0;
  for (const tb of tokenBatches) {
    for (const rb of routerBatches) {
      idx++;
      console.log(`tx ${idx}/${tokenBatches.length * routerBatches.length}: batchApprove(tokens=${tb.length}, routers=${rb.length})`);
      const txHash = await walletClient.writeContract({
        address: arbContract,
        abi: ARB_ABI,
        functionName: 'batchApprove',
        args: [tb, rb],
        account,
        chain,
      });
      console.log(`  sent: ${txHash}`);
      await publicClient.waitForTransactionReceipt({ hash: txHash });
      console.log('  confirmed');
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});


