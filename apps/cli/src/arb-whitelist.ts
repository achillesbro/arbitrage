#!/usr/bin/env tsx

/**
 * Check and update router whitelist in SimpleArbitrage contract
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getArbContractAddress } from '@amm-arb-bot/core';

// Contract address (uses ARB_CONTRACT env var or default)
const ARB_CONTRACT = getArbContractAddress() as `0x${string}`;

// All known routers from registry
const ALL_ROUTERS = {
  HYPERSWAP_V3: '0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D',
  KITTENSWAP: '0x4e73E421480a7E0C24fB3c11019254edE194f736',
  HYBRA_CL_V3: '0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801',
  HYBRA_CL_V4: '0xbEc2Bf10B7172C8E5621569bD285E9adB1806426',
  ULTRASOLID_V3: '0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6',
  ULTRASOLID_V2: '0xaF9C7c48e8489F640c6694037bA24846a1fEC60e',
  RAMSES_V3: '0x76D91074B46fF76E04FE59a90526a40009943fd2',
  RAMSES_V2: '0xdcC44285fBc236457A5cd91C2f77AD8421B0D8ED',
  HYBRA_SOLIDLY: '0x0d76Fcf33C6EDeD05696549757d136788C98CC9D',
  HYPERSWAP_V2: '0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A',
  PROJECT_X_V3: '0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B',
  NEST_EXCHANGE: '0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9',
} as const;

const ARB_ABI = [
  { name: 'isRouterAllowed', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
  { name: 'setRoutersAllowed', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address[]' }], outputs: [] },
  { name: 'setRouterAllowed', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'bool' }], outputs: [] },
] as const;

function arg(k: string, d?: string) {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.split('=')[1] : d;
}

async function main() {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const pk = process.env.PRIVATE_KEY || process.env.PK;
  if (!pk) throw new Error('PRIVATE_KEY required');

  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });

  const account = privateKeyToAccount(pk as `0x${string}`);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const walletClient = createWalletClient({ account, chain, transport: http(rpc) });

  const action = arg('action', 'check');

  console.log('═'.repeat(60));
  console.log('Router Whitelist Manager');
  console.log('═'.repeat(60));
  console.log(`Contract: ${ARB_CONTRACT}`);
  console.log(`Wallet: ${account.address}`);
  console.log('─'.repeat(60));

  if (action === 'check') {
    console.log('\nChecking whitelist status for all routers:\n');
    
    const status: Array<{ name: string; router: string; allowed: boolean }> = [];
    
    for (const [name, router] of Object.entries(ALL_ROUTERS)) {
      const allowed = await publicClient.readContract({
        address: ARB_CONTRACT,
        abi: ARB_ABI,
        functionName: 'isRouterAllowed',
        args: [router as `0x${string}`]
      });
      status.push({ name, router, allowed });
      console.log(`  ${name.padEnd(20)} ${router} ${allowed ? '✅' : '❌'}`);
    }

    const missing = status.filter(s => !s.allowed);
    if (missing.length > 0) {
      console.log(`\n⚠️  ${missing.length} router(s) not whitelisted:`);
      for (const s of missing) {
        console.log(`  - ${s.name}: ${s.router}`);
      }
      console.log(`\nTo add them, run:`);
      console.log(`  npx tsx src/arb-whitelist.ts --action=add`);
    } else {
      console.log(`\n✅ All routers are whitelisted!`);
    }

  } else if (action === 'add') {
    // Check which ones are missing
    const missing: `0x${string}`[] = [];
    
    for (const [name, router] of Object.entries(ALL_ROUTERS)) {
      const allowed = await publicClient.readContract({
        address: ARB_CONTRACT,
        abi: ARB_ABI,
        functionName: 'isRouterAllowed',
        args: [router as `0x${string}`]
      });
      if (!allowed) {
        missing.push(router as `0x${string}`);
        console.log(`Missing: ${name} (${router})`);
      }
    }

    if (missing.length === 0) {
      console.log('\n✅ All routers are already whitelisted!');
      return;
    }

    console.log(`\nAdding ${missing.length} router(s) to whitelist...`);
    
    const hash = await walletClient.writeContract({
      address: ARB_CONTRACT,
      abi: ARB_ABI,
      functionName: 'setRoutersAllowed',
      args: [missing],
      account,
      chain,
    });

    console.log(`Tx sent: ${hash}`);
    console.log('Waiting for confirmation...');

    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);
    console.log(`Gas used: ${receipt.gasUsed}`);

    if (receipt.status === 'success') {
      console.log(`\n✅ Whitelisted ${missing.length} router(s)!`);
    }

  } else if (action === 'add-all') {
    // Add all routers (even if already whitelisted - safe to call)
    const routers = Object.values(ALL_ROUTERS) as `0x${string}`[];
    
    console.log(`\nAdding all ${routers.length} routers to whitelist...`);
    
    const hash = await walletClient.writeContract({
      address: ARB_CONTRACT,
      abi: ARB_ABI,
      functionName: 'setRoutersAllowed',
      args: [routers],
      account,
      chain,
    });

    console.log(`Tx sent: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);

  } else {
    console.log(`
Usage:
  npx tsx src/arb-whitelist.ts --action=check      Check whitelist status
  npx tsx src/arb-whitelist.ts --action=add         Add missing routers
  npx tsx src/arb-whitelist.ts --action=add-all     Add all routers (safe, idempotent)
`);
  }

  console.log('═'.repeat(60));
}

main().catch(e => { console.error(e); process.exit(1); });

