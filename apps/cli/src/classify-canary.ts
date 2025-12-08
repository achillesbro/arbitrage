import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, parseUnits, formatUnits, defineChain, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { classifyPool, getProfileByKey, adapterFromProfile, applySlippageDex as applySlippage, decodeRevertReason } from '@amm-arb-bot/core';

// Minimal ERC20 ABI for balance and approval checks
const ERC20_ABI = [
  {
    type: 'function',
    name: 'balanceOf',
    stateMutability: 'view',
    inputs: [{ name: 'account', type: 'address' }],
    outputs: [{ type: 'uint256' }]
  },
  {
    type: 'function',
    name: 'allowance',
    stateMutability: 'view',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' }
    ],
    outputs: [{ type: 'uint256' }]
  },
  {
    type: 'function',
    name: 'approve',
    stateMutability: 'nonpayable',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' }
    ],
    outputs: [{ type: 'bool' }]
  }
] as const;

const chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC || process.env.HYPEREVM_RPC_URL || ''] } },
});

async function main() {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) throw new Error('RPC or HYPEREVM_RPC_URL environment variable is required');
  const profileKey = process.env.DEX_KEY ?? 'hyperswap_v2';
  const pool = process.env.POOL as `0x${string}`;     // target pair/pool address
  const tokenIn  = process.env.TOKEN_IN  as `0x${string}`;
  const tokenOut = process.env.TOKEN_OUT as `0x${string}`;
  const decIn = Number(process.env.DEC_IN ?? 6);
  const amountIn = parseUnits(process.env.AMOUNT_IN ?? '5', decIn);

  const traits = await classifyPool(pool, { rpc, preferCache: process.env.FORCE_RECLASSIFY !== 'true' });
  console.log('traits:', traits);

  // Validate token addresses match pool's token set
  const poolTokens = [traits.token0.toLowerCase(), traits.token1.toLowerCase()];
  const inputTokens = [tokenIn.toLowerCase(), tokenOut.toLowerCase()];
  const tokensMatch = 
    (inputTokens[0] === poolTokens[0] && inputTokens[1] === poolTokens[1]) ||
    (inputTokens[0] === poolTokens[1] && inputTokens[1] === poolTokens[0]);
  
  if (!tokensMatch) {
    throw new Error(
      `Token mismatch: Pool has tokens ${traits.token0}/${traits.token1}, ` +
      `but quote requested ${tokenIn}/${tokenOut}`
    );
  }

  const profile = getProfileByKey(profileKey);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  
  // PK is optional for testing (only needed for execution)
  const pk = process.env.PK || process.env.PRIVATE_KEY;
  let account, walletClient;
  if (pk) {
    account = privateKeyToAccount(pk as `0x${string}`);
    walletClient = createWalletClient({ account, chain, transport: http(rpc) });
  }
  
  const adapter = adapterFromProfile(profile, { publicClient, walletClient });

  // Map traits → adapter params
  const fee = traits.family === 'univ3' ? traits.fee : undefined;
  const stable = traits.family === 'univ2_solidly' ? traits.stable : undefined;
  
  // For Algebra, pass the pool address for deployer validation
  if (traits.family === 'algebra') {
    // The adapter will use the pool address from traits to validate deployer
    // We can pass it via a custom param or the adapter can get it from the factory
  }

  let quote, minOut, deadline;
  try {
    // Pass pool address for Algebra to enable spot quote
    const quoteParams: any = { tokenIn, tokenOut, amountIn, fee, stable };
    if (traits.family === 'algebra') {
      quoteParams.poolAddress = pool;
    }
    quote = await adapter.quote(quoteParams);
    minOut = applySlippage(quote.amountOut);
    deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
  } catch (quoteError) {
    console.error('Quote failed:', quoteError instanceof Error ? quoteError.message : String(quoteError));
    console.log('(Classification successful, but quote failed - this may be a quoter interface issue)');
    return;
  }

  // Display quote with family-specific messaging
  const profileFamily = profile.family;
  if (profileFamily === 'algebra') {
    console.log('Algebra quote (spot-only):', quote.amountOut.toString());
    console.log('minOut:', minOut.toString());
    console.log('(Algebra execution disabled - quote-only mode)');
  } else {
    console.log('quote:', quote.amountOut.toString());
    console.log('minOut:', minOut.toString());
  }

  // Only encode swap if we have an account (PK provided) AND profile family allows execution
  // Use profile.family instead of traits.family to respect DEX_KEY choice
  if (account && walletClient && profileFamily !== 'algebra') {
    try {
      const enc = await adapter.encodeSwap({
        tokenIn, tokenOut, amountIn,
        amountOutMinimum: minOut,
        recipient: account.address,
        deadline,
        fee, stable
      });

      console.log('to:', enc.to);
      console.log('calldata.len:', (enc.data.length - 2) / 2);

      if (process.env.EXECUTE === 'true') {
        // Check balance and approval before executing
        console.log('\n=== Pre-flight checks ===');
        
        // Check balance
        const balance = await publicClient.readContract({
          address: tokenIn,
          abi: ERC20_ABI,
          functionName: 'balanceOf',
          args: [account.address]
        }) as bigint;
        
        console.log(`Balance: ${balance.toString()} (${formatUnits(balance, decIn)} tokens)`);
        console.log(`Required: ${amountIn.toString()} (${formatUnits(amountIn, decIn)} tokens)`);
        
        if (balance < amountIn) {
          throw new Error(`Insufficient balance: have ${formatUnits(balance, decIn)}, need ${formatUnits(amountIn, decIn)}`);
        }
        
        // Check approval
        const routerAddress = enc.to;
        const currentAllowance = await publicClient.readContract({
          address: tokenIn,
          abi: ERC20_ABI,
          functionName: 'allowance',
          args: [account.address, routerAddress]
        }) as bigint;
        
        console.log(`Current allowance: ${currentAllowance.toString()}`);
        console.log(`Required allowance: ${amountIn.toString()}`);
        
        if (currentAllowance < amountIn) {
          console.log('\nApproval needed. Approving router...');
          const approveData = encodeFunctionData({
            abi: ERC20_ABI,
            functionName: 'approve',
            args: [routerAddress, amountIn * 2n] // Approve 2x to avoid frequent re-approvals
          });
          
          const approveHash = await walletClient.sendTransaction({
            to: tokenIn,
            data: approveData,
            account
          });
          
          console.log('Approve tx:', approveHash);
          console.log('Waiting for approval confirmation...');
          const approveReceipt = await publicClient.waitForTransactionReceipt({ hash: approveHash });
          console.log('Approval confirmed in block:', approveReceipt.blockNumber);
        } else {
          console.log('Sufficient allowance already set.');
        }
        
        console.log('\n=== Executing swap ===');
        try {
          // Try to simulate first to get better error messages
          try {
            await publicClient.call({
              account: account.address,
              to: enc.to,
              data: enc.data,
              value: enc.value ?? 0n
            });
          } catch (simError: any) {
            // If simulation fails, try to decode the error
            const revertReason = decodeRevertReason(simError);
            if (revertReason && revertReason !== simError?.message) {
              console.error('Simulation revert reason:', revertReason);
            } else if (simError?.data) {
              console.error('Simulation revert data:', simError.data);
            }
            // Don't throw here, still try to send the transaction
            console.log('Simulation failed, but attempting transaction anyway...');
          }
          
          const hash = await walletClient.sendTransaction({ 
            to: enc.to, 
            data: enc.data, 
            value: enc.value ?? 0n, 
            account 
          });
          console.log('tx:', hash);
          console.log('Waiting for confirmation...');
          const receipt = await publicClient.waitForTransactionReceipt({ hash });
          console.log('Confirmed in block:', receipt.blockNumber);
          console.log('Status:', receipt.status === 'success' ? 'SUCCESS' : 'FAILED');
        } catch (txError: any) {
          console.error('Transaction failed:', txError instanceof Error ? txError.message : String(txError));
          // Try to decode revert reason
          const revertReason = decodeRevertReason(txError);
          if (revertReason && revertReason !== txError?.message) {
            console.error('Revert reason:', revertReason);
          }
          if (txError?.data) {
            console.error('Revert data:', txError.data);
          }
          if (txError?.cause?.data) {
            console.error('Revert data (cause):', txError.cause.data);
          }
          if (txError?.shortMessage) {
            console.error('Short message:', txError.shortMessage);
          }
          throw txError;
        }
      }
    } catch (encodeError) {
      console.error('Encode failed:', encodeError instanceof Error ? encodeError.message : String(encodeError));
    }
  } else if (!account || !walletClient) {
    if (profileFamily !== 'algebra') {
      console.log('(PK not provided - skipping encode/execute)');
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
