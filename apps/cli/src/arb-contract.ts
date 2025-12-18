#!/usr/bin/env tsx

/**
 * CLI for interacting with SimpleArbitrage contract
 * 
 * Usage:
 *   pnpm cli arb-contract --action=info
 *   pnpm cli arb-contract --action=withdraw --token=0x...
 *   pnpm cli arb-contract --action=approve --token=0x...
 *   pnpm cli arb-contract --action=balance --token=0x...
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, defineChain, formatUnits, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getArbContractAddress } from '@amm-arb-bot/core';

// Contract address (uses ARB_CONTRACT env var or default)
const ARB_CONTRACT = getArbContractAddress() as `0x${string}`;

// WHYPE (Wrapped HYPE) address on HyperEVM
const WHYPE = '0x5555555555555555555555555555555555555555' as const;

// Known routers (must match arb-whitelist.ts)
const ROUTERS = {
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

// Minimal ABIs
const ARB_ABI = [
  { name: 'owner', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'address' }] },
  { name: 'totalArbitrages', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { name: 'totalProfitWei', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] },
  { name: 'isRouterAllowed', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
  { name: 'isExecutorAllowed', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'bool' }] },
  { name: 'getBalance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'emergencyWithdraw', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }], outputs: [] },
  { name: 'withdrawTo', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }, { type: 'address' }], outputs: [] },
  { name: 'approveRouter', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'uint256' }], outputs: [] },
  { name: 'batchApprove', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address[]' }, { type: 'address[]' }], outputs: [] },
] as const;

const ERC20_ABI = [
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'decimals', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint8' }] },
  { name: 'symbol', type: 'function', stateMutability: 'view', inputs: [], outputs: [{ type: 'string' }] },
  { name: 'allowance', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'approve', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
] as const;

// WHYPE (WETH-style) ABI for wrap/unwrap
const WHYPE_ABI = [
  { name: 'deposit', type: 'function', stateMutability: 'payable', inputs: [], outputs: [] },
  { name: 'withdraw', type: 'function', stateMutability: 'nonpayable', inputs: [{ name: 'wad', type: 'uint256' }], outputs: [] },
  { name: 'balanceOf', type: 'function', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] },
  { name: 'transfer', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] },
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

  const action = arg('action', 'info');
  const token = arg('token') as `0x${string}` | undefined;

  console.log('═'.repeat(60));
  console.log('SimpleArbitrage Contract CLI');
  console.log('═'.repeat(60));
  console.log(`Contract: ${ARB_CONTRACT}`);
  console.log(`Wallet: ${account.address}`);
  console.log(`Action: ${action}`);
  console.log('─'.repeat(60));

  if (action === 'info') {
    // Get contract info
    const [owner, totalArbs, totalProfit] = await Promise.all([
      publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'owner' }),
      publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'totalArbitrages' }),
      publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'totalProfitWei' }),
    ]);

    console.log(`\nOwner: ${owner}`);
    console.log(`Total Arbitrages: ${totalArbs}`);
    console.log(`Total Profit (wei): ${totalProfit}`);
    console.log(`You are owner: ${owner.toLowerCase() === account.address.toLowerCase()}`);

    // Check if executor allowed
    const canExecute = await publicClient.readContract({
      address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'isExecutorAllowed', args: [account.address]
    });
    console.log(`Can execute: ${canExecute}`);

    // Check router whitelist (which routers the contract can call)
    console.log('\nRouter Whitelist (contract can call these routers):');
    for (const [name, addr] of Object.entries(ROUTERS)) {
      const allowed = await publicClient.readContract({
        address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'isRouterAllowed', args: [addr as `0x${string}`]
      });
      console.log(`  ${name}: ${allowed ? '✅' : '❌'}`);
    }
    console.log('  (Note: Whitelist ≠ Approval. Routers must also be approved to spend tokens)');

    // Get native HYPE balance
    const nativeBalance = await publicClient.getBalance({ address: ARB_CONTRACT });
    console.log(`\nContract Native Balance: ${formatUnits(nativeBalance, 18)} HYPE`);

  } else if (action === 'balance') {
    if (!token) throw new Error('--token=0x... required');

    const [balance, decimals, symbol] = await Promise.all([
      publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'getBalance', args: [token] }),
      publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
      publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => 'UNKNOWN'),
    ]);

    console.log(`\nToken: ${symbol} (${token})`);
    console.log(`Contract Balance: ${formatUnits(balance, decimals)} ${symbol}`);

    // Check allowances for each router
    // Note: We check if ARB_CONTRACT has approved each router to spend the token
    // ERC20.allowance(owner, spender) - owner is ARB_CONTRACT, spender is router
    console.log('\nAllowances (contract → routers):');
    for (const [name, router] of Object.entries(ROUTERS)) {
      try {
        const allowance = await publicClient.readContract({
          address: token, abi: ERC20_ABI, functionName: 'allowance', args: [ARB_CONTRACT, router as `0x${string}`]
        });
        const status = allowance > 0n ? `✅ ${formatUnits(allowance, decimals)}` : '❌ 0';
        console.log(`  ${name}: ${status}`);
      } catch (e) {
        console.log(`  ${name}: ❌ Error checking allowance`);
      }
    }

  } else if (action === 'withdraw') {
    if (!token) throw new Error('--token=0x... required (use 0x0 for native HYPE)');

    const isNative = token === '0x0000000000000000000000000000000000000000' || token === '0x0';
    const tokenAddr = isNative ? '0x0000000000000000000000000000000000000000' : token;

    console.log(`\nWithdrawing ${isNative ? 'native HYPE' : token} from contract...`);

    // Check balance first
    if (isNative) {
      const balance = await publicClient.getBalance({ address: ARB_CONTRACT });
      console.log(`Current balance: ${formatUnits(balance, 18)} HYPE`);
    } else {
      const [balance, decimals, symbol] = await Promise.all([
        publicClient.readContract({ address: ARB_CONTRACT, abi: ARB_ABI, functionName: 'getBalance', args: [tokenAddr as `0x${string}`] }),
        publicClient.readContract({ address: tokenAddr as `0x${string}`, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
        publicClient.readContract({ address: tokenAddr as `0x${string}`, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => 'TOKEN'),
      ]);
      console.log(`Current balance: ${formatUnits(balance, decimals)} ${symbol}`);
    }

    const hash = await walletClient.writeContract({
      address: ARB_CONTRACT,
      abi: ARB_ABI,
      functionName: 'emergencyWithdraw',
      args: [tokenAddr as `0x${string}`],
      account,
      chain,
    });

    console.log(`Tx sent: ${hash}`);
    console.log('Waiting for confirmation...');

    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);
    console.log(`Gas used: ${receipt.gasUsed}`);

  } else if (action === 'approve') {
    if (!token) throw new Error('--token=0x... required');

    const [decimals, symbol] = await Promise.all([
      publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
      publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => 'TOKEN'),
    ]);

    console.log(`\nApproving ${symbol} for all ${Object.keys(ROUTERS).length} routers...`);
    console.log('Routers to approve:');
    for (const [name, router] of Object.entries(ROUTERS)) {
      console.log(`  - ${name}: ${router}`);
    }

    const routers = Object.values(ROUTERS) as `0x${string}`[];

    const hash = await walletClient.writeContract({
      address: ARB_CONTRACT,
      abi: ARB_ABI,
      functionName: 'batchApprove',
      args: [[token], routers],
      account,
      chain,
    });

    console.log(`\nTx sent: ${hash}`);
    console.log('Waiting for confirmation...');

    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);
    console.log(`Gas used: ${receipt.gasUsed}`);
    
    if (receipt.status === 'success') {
      console.log(`\n✅ Approved ${symbol} for all ${routers.length} routers in one transaction!`);
      console.log('   You can verify with: --action=balance --token=' + token);
    }

  } else if (action === 'fund') {
    // Fund contract by transferring tokens to it
    if (!token) throw new Error('--token=0x... required');
    const amount = arg('amount');
    if (!amount) throw new Error('--amount=X required (human readable)');

    const [decimals, symbol] = await Promise.all([
      publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'decimals' }).catch(() => 18),
      publicClient.readContract({ address: token, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => 'TOKEN'),
    ]);

    const amountWei = parseUnits(amount, decimals);
    console.log(`\nTransferring ${amount} ${symbol} to contract...`);

    const hash = await walletClient.writeContract({
      address: token,
      abi: [{ name: 'transfer', type: 'function', stateMutability: 'nonpayable', inputs: [{ type: 'address' }, { type: 'uint256' }], outputs: [{ type: 'bool' }] }],
      functionName: 'transfer',
      args: [ARB_CONTRACT, amountWei],
      account,
      chain,
    });

    console.log(`Tx sent: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);

  } else if (action === 'wrap') {
    // Wrap native HYPE → WHYPE (in your wallet, then optionally send to contract)
    const amount = arg('amount');
    if (!amount) throw new Error('--amount=X required (in HYPE)');

    const amountWei = parseUnits(amount, 18);
    const toContract = arg('toContract', 'false') === 'true';

    console.log(`\nWrapping ${amount} HYPE → WHYPE...`);

    // Check native balance
    const nativeBalance = await publicClient.getBalance({ address: account.address });
    console.log(`Your native HYPE: ${formatUnits(nativeBalance, 18)}`);

    if (nativeBalance < amountWei) {
      throw new Error(`Insufficient HYPE balance: have ${formatUnits(nativeBalance, 18)}, need ${amount}`);
    }

    // Call WHYPE.deposit() with value
    const hash = await walletClient.writeContract({
      address: WHYPE,
      abi: WHYPE_ABI,
      functionName: 'deposit',
      args: [],
      value: amountWei,
      account,
      chain,
    });

    console.log(`Wrap tx: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);

    if (receipt.status === 'success' && toContract) {
      console.log(`\nTransferring ${amount} WHYPE to contract...`);
      const transferHash = await walletClient.writeContract({
        address: WHYPE,
        abi: WHYPE_ABI,
        functionName: 'transfer',
        args: [ARB_CONTRACT, amountWei],
        account,
        chain,
      });
      const transferReceipt = await publicClient.waitForTransactionReceipt({ hash: transferHash });
      console.log(`Transfer: ${transferReceipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);
    }

    // Show final balances
    const whypeBalance = await publicClient.readContract({
      address: WHYPE, abi: WHYPE_ABI, functionName: 'balanceOf', args: [account.address]
    });
    console.log(`\nYour WHYPE balance: ${formatUnits(whypeBalance, 18)}`);

  } else if (action === 'unwrap') {
    // Unwrap WHYPE → native HYPE
    const amount = arg('amount');
    if (!amount) throw new Error('--amount=X required (in WHYPE)');

    const amountWei = parseUnits(amount, 18);

    console.log(`\nUnwrapping ${amount} WHYPE → HYPE...`);

    // Check WHYPE balance
    const whypeBalance = await publicClient.readContract({
      address: WHYPE, abi: WHYPE_ABI, functionName: 'balanceOf', args: [account.address]
    });
    console.log(`Your WHYPE: ${formatUnits(whypeBalance, 18)}`);

    if (whypeBalance < amountWei) {
      throw new Error(`Insufficient WHYPE balance: have ${formatUnits(whypeBalance, 18)}, need ${amount}`);
    }

    // Call WHYPE.withdraw()
    const hash = await walletClient.writeContract({
      address: WHYPE,
      abi: WHYPE_ABI,
      functionName: 'withdraw',
      args: [amountWei],
      account,
      chain,
    });

    console.log(`Unwrap tx: ${hash}`);
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    console.log(`Status: ${receipt.status === 'success' ? '✅ SUCCESS' : '❌ FAILED'}`);

    // Show final balance
    const nativeBalance = await publicClient.getBalance({ address: account.address });
    console.log(`\nYour native HYPE: ${formatUnits(nativeBalance, 18)}`);

  } else {
    console.log(`
Unknown action: ${action}

Available actions:
  --action=info                        Show contract info and router whitelist
  --action=balance --token=0x...       Check token balance and allowances
  --action=withdraw --token=0x...      Emergency withdraw token (0x0 for HYPE)
  --action=approve --token=0x...       Approve token for all routers
  --action=fund --token=0x... --amount=X  Transfer tokens to contract
  --action=wrap --amount=X [--toContract=true]  Wrap HYPE → WHYPE
  --action=unwrap --amount=X           Unwrap WHYPE → HYPE
`);
  }

  console.log('═'.repeat(60));
}

main().catch(e => { console.error(e); process.exit(1); });

