/**
 * Pre-approve tokens for all known routers
 * Usage: TOKEN=0x... npx tsx apps/cli/src/preapprove.ts
 * 
 * This approves the token for all known DEX routers with MAX_UINT256
 * so future swaps don't need approval transactions.
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, defineChain, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getAllRouterAddresses, preApproveToken, isApprovalCached } from '@amm-arb-bot/core';

const chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC || process.env.HYPEREVM_RPC_URL || ''] } },
});

async function main() {
  const token = process.env.TOKEN as Address;
  if (!token || !token.startsWith('0x')) {
    console.error('Usage: TOKEN=0x... npx tsx apps/cli/src/preapprove.ts');
    console.error('  TOKEN: ERC20 token address to approve');
    process.exit(1);
  }
  
  const pk = process.env.PRIVATE_KEY || process.env.EVM_PRIVATE_KEY;
  if (!pk) {
    console.error('PRIVATE_KEY or EVM_PRIVATE_KEY required');
    process.exit(1);
  }
  
  const account = privateKeyToAccount(pk as `0x${string}`);
  console.log(`Wallet: ${account.address}`);
  console.log(`Token: ${token}`);
  
  const publicClient = createPublicClient({
    chain,
    transport: http(process.env.RPC || process.env.HYPEREVM_RPC_URL),
  });
  
  const walletClient = createWalletClient({
    chain,
    transport: http(process.env.RPC || process.env.HYPEREVM_RPC_URL),
    account,
  });
  
  // Get all known routers
  const routers = getAllRouterAddresses();
  console.log(`\nFound ${routers.length} known routers:`);
  
  // Check which are already approved
  const needsApproval: Address[] = [];
  const alreadyCached: Address[] = [];
  
  for (const router of routers) {
    if (isApprovalCached(token, router)) {
      alreadyCached.push(router);
    } else {
      needsApproval.push(router);
    }
  }
  
  console.log(`  Already approved (cached): ${alreadyCached.length}`);
  console.log(`  Need approval: ${needsApproval.length}`);
  
  if (needsApproval.length === 0) {
    console.log('\n✅ All routers already approved!');
    return;
  }
  
  console.log(`\nApproving ${needsApproval.length} routers...`);
  
  const startTime = Date.now();
  const result = await preApproveToken({
    publicClient,
    walletClient,
    token,
    owner: account.address,
    spenders: needsApproval,
    skipCached: true,
  });
  
  const elapsed = Date.now() - startTime;
  
  console.log(`\n[RESULTS]`);
  console.log(`  Approved: ${result.approved.length}`);
  console.log(`  Skipped (already approved): ${result.skipped.length}`);
  console.log(`  Failed: ${result.failed.length}`);
  console.log(`  Time: ${(elapsed / 1000).toFixed(2)}s`);
  
  if (result.approved.length > 0) {
    console.log(`\nApproved routers:`);
    for (const r of result.approved) {
      console.log(`  ✅ ${r}`);
    }
  }
  
  if (result.failed.length > 0) {
    console.log(`\nFailed routers:`);
    for (const r of result.failed) {
      console.log(`  ❌ ${r}`);
    }
  }
  
  console.log('\n✅ Done! Future swaps with this token will skip approval.');
}

main().catch(e => { console.error(e); process.exit(1); });

