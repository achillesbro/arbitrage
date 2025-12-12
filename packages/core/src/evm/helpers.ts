import { Address, type PublicClient, type WalletClient } from 'viem';
import { ERC20_ABI } from '../erc20.js';
import { isApprovalCached, cacheApproval } from './approvalCache.js';

const MAX_UINT256 = 2n ** 256n - 1n;

export async function ensureApproval({
  publicClient, walletClient, token, owner, spender, amount, trustCache = true
}: {
  publicClient: PublicClient; walletClient: WalletClient; token: Address; owner: Address; spender: Address; amount: bigint; trustCache?: boolean;
}): Promise<{ hash: `0x${string}` | null; alreadyApproved: boolean; fromCache: boolean }> {
  // Fast path: check cache first (no RPC call)
  if (trustCache && isApprovalCached(token, spender)) {
    return { hash: null, alreadyApproved: true, fromCache: true };
  }
  
  const allowance: bigint = await publicClient.readContract({
    address: token, abi: ERC20_ABI, functionName: 'allowance', args: [owner, spender]
  });
  
  if (allowance >= amount) {
    // Cache infinite approvals for future
    if (allowance >= 10n ** 30n) {
      cacheApproval(token, spender);
    }
    return { hash: null, alreadyApproved: true, fromCache: false };
  }
  
    if (!walletClient.account) {
      throw new Error('WalletClient has no account');
    }
  
  console.log(`[approval] Current: ${allowance}, required: ${amount}. Approving max uint256...`);
  
  // Approve max to avoid future approvals
  const hash = await walletClient.writeContract({
    address: token, 
    abi: ERC20_ABI, 
    functionName: 'approve', 
    args: [spender, MAX_UINT256],
      chain: walletClient.chain,
      account: walletClient.account
    });
  
  console.log(`[approval] Tx sent: ${hash}, waiting for confirmation...`);
  
  // CRITICAL: Wait for approval to be mined before returning
  // Otherwise the swap tx will be sent with the same nonce
  await publicClient.waitForTransactionReceipt({ hash });
  
  console.log(`[approval] Confirmed`);
  
  // Cache the new approval
  cacheApproval(token, spender);
  
  return { hash, alreadyApproved: false, fromCache: false };
}

export async function trySimulate({ publicClient, to, data, account, value = 0n }:{
  publicClient: PublicClient; to: Address; data: `0x${string}`; account: Address; value?: bigint;
}) {
  try {
    return await publicClient.simulateContract({
      address: to, abi: [{ "type":"function","name":"_","stateMutability":"nonpayable","inputs":[],"outputs":[] }] as any,
      functionName: '_', args: [], // not used, only raw data matters
      account, value, data
    } as any);
  } catch (e) { return null; }
}
