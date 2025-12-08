import { parseAbi, type Address, type PublicClient, type WalletClient } from "viem";

export const ERC20_ABI = parseAbi([
  "function decimals() view returns (uint8)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 amount) returns (bool)",
  "function balanceOf(address) view returns (uint256)"
]);

export async function ensureApproval(
  pub: PublicClient,
  w: WalletClient,
  token: Address,
  owner: Address,
  spender: Address,
  minAmount: bigint
) {
  const allowance = await pub.readContract({
    address: token, abi: ERC20_ABI, functionName: "allowance", args: [owner, spender]
  }) as bigint;
  
  if (allowance >= minAmount) {
    return { hash: null as `0x${string}` | null, alreadyApproved: true, allowance };
  }
  
  if (!w.account) throw new Error("WalletClient has no account");
  
  console.log(`   Current allowance: ${allowance.toString()}, required: ${minAmount.toString()}`);
  console.log(`   Approving ${spender} for max uint256...`);
  
  const hash = await w.writeContract({
    address: token,
    abi: ERC20_ABI,
    functionName: "approve",
    args: [spender, (2n**256n - 1n)],
    chain: w.chain,
    account: w.account
  });
  
  console.log(`   ✅ Approval transaction sent: ${hash}`);
  console.log(`   ⏳ Waiting for confirmation...`);
  
  // Wait for transaction confirmation
  await pub.waitForTransactionReceipt({ hash });
  console.log(`   ✅ Approval confirmed`);
  
  return { hash, alreadyApproved: false, allowance };
}

