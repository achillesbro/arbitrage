import { Address, type PublicClient, type WalletClient } from 'viem';
import { ERC20_ABI } from '../erc20.js';

export async function ensureApproval({
  publicClient, walletClient, token, owner, spender, amount
}: {
  publicClient: PublicClient; walletClient: WalletClient; token: Address; owner: Address; spender: Address; amount: bigint;
}) {
  const allowance: bigint = await publicClient.readContract({
    address: token, abi: ERC20_ABI, functionName: 'allowance', args: [owner, spender]
  });
  if (allowance < amount) {
    if (!walletClient.account) {
      throw new Error('WalletClient has no account');
    }
    await walletClient.writeContract({
      address: token, abi: ERC20_ABI, functionName: 'approve', args: [spender, amount],
      chain: walletClient.chain,
      account: walletClient.account
    });
  }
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
