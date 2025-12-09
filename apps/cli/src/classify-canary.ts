import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, parseUnits, formatUnits, defineChain, encodeFunctionData } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { classifyPool, getProfileByKey, adapterFromProfile, applySlippageDex as applySlippage, decodeRevertReason, getExecutionAdapter, makeURStrategy } from '@amm-arb-bot/core';
import type { URExecPlan } from '@amm-arb-bot/core';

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
  const useUR = process.env.USE_UR === 'true' || process.env['--use-ur'] === 'true';

  let traits;
  try {
    traits = await classifyPool(pool, { rpc, preferCache: process.env.FORCE_RECLASSIFY !== 'true' });
    console.log('traits:', traits);
  } catch (classifyError) {
    console.error('Classification failed:', classifyError instanceof Error ? classifyError.message : String(classifyError));
    if (process.env.SKIP_CLASSIFICATION === 'true') {
      console.log('SKIP_CLASSIFICATION=true: Creating minimal traits from profile...');
      // Create minimal traits based on profile family
      const profile = getProfileByKey(profileKey);
      const minimalTraits: any = {
        pool,
        family: profile.family as any,
        token0: tokenIn, // Will be validated later
        token1: tokenOut,
        liquidityOK: true, // Assume OK
        src: 'manual' as any,
        ts: Date.now()
      };
      if (profile.family === 'univ3' && profile.meta?.variant === 'feeTiered') {
        minimalTraits.fee = 2500; // Default fee, should be provided via env
      }
      if (profile.family === 'univ3' && profile.meta?.variant === 'tickSpacing') {
        minimalTraits.variant = 'tickSpacing';
        // Only set tickSpacing if explicitly provided, otherwise let adapter discover it
        if (process.env.TICK_SPACING) {
          minimalTraits.tickSpacing = Number(process.env.TICK_SPACING);
        }
      }
      traits = minimalTraits;
      console.log('Using minimal traits:', traits);
    } else {
      throw classifyError;
    }
  }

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
  const traitsWithVariant = traits as typeof traits & { variant?: string; tickSpacing?: number };
  const fee = traits.family === 'univ3' && traitsWithVariant.variant === 'feeTiered' ? traits.fee : undefined;
  // For tick-spacing, use from traits if available, otherwise let adapter discover
  const tickSpacing = traits.family === 'univ3' && traitsWithVariant.variant === 'tickSpacing' 
    ? (traitsWithVariant.tickSpacing !== undefined ? traitsWithVariant.tickSpacing : undefined)
    : undefined;
  const stable = traits.family === 'univ2_solidly' ? traits.stable : undefined;
  
  // For Algebra, pass the pool address for deployer validation
  if (traits.family === 'algebra') {
    // The adapter will use the pool address from traits to validate deployer
    // We can pass it via a custom param or the adapter can get it from the factory
  }

  let quote, minOut, deadline;
  deadline = BigInt(Math.floor(Date.now() / 1000) + 120);
  try {
    // Pass pool address for Algebra, tick-spacing pools, and V3 for spot fallback + dynamic fee reading
    const quoteParams: any = { tokenIn, tokenOut, amountIn, fee, tickSpacing, stable };
    const needsPoolAddress = traits.family === 'algebra' || 
      (traits.family === 'univ3' && 'variant' in traits && (traits as { variant?: string }).variant === 'tickSpacing') ||
      (traits.family === 'univ3' && traitsWithVariant.variant === 'feeTiered'); // V3 needs pool for spot fallback + dynamic fee
    if (needsPoolAddress) {
      quoteParams.poolAddress = pool;
    }
    quote = await adapter.quote(quoteParams);
    // Use spot-derived minOut if available, otherwise apply slippage
    if (quote.aux?.minOutSpot) {
      const minOutSpotValue = quote.aux.minOutSpot;
      minOut = typeof minOutSpotValue === 'bigint' ? minOutSpotValue : BigInt(String(minOutSpotValue));
      console.log('[MINOUT] spot-derived:', minOut.toString());
    } else {
      minOut = applySlippage(quote.amountOut);
    }
  } catch (quoteError) {
    console.error('Quote failed:', quoteError instanceof Error ? quoteError.message : String(quoteError));
    console.log('(Classification successful, but quote failed - cannot proceed without minOut)');
    minOut = 0n;
    quote = null;
  }

  // Display quote with family-specific messaging
  const profileFamily = profile.family;
  if (quote) {
    const method = quote.aux?.method || 'unknown';
    if (profileFamily === 'algebra') {
      console.log('Algebra quote (spot-only):', quote.amountOut.toString());
      console.log('minOut:', minOut.toString());
      const label = typeof profile.meta?.label === 'string' ? profile.meta.label : '';
      if (label.includes('Kittenswap') || profileKey === 'kittenswap_algebra') {
        const deployer = profile.meta?.algebraDeployer ?? '0x0000000000000000000000000000000000000000';
        console.log('[ALGB] deployer used:', deployer);
      }
    } else {
      console.log('quote:', quote.amountOut.toString(), `[method: ${method}]`);
      console.log('minOut:', minOut.toString());
      if (traits.family === 'univ3' && traitsWithVariant.variant === 'tickSpacing') {
        console.log('tickSpacing:', traitsWithVariant.tickSpacing || 'unknown');
      }
      // UltraSolid-specific logging
      const label = typeof profile.meta?.label === 'string' ? profile.meta.label : '';
      if (label.includes('UltraSolid')) {
        console.log('router:', profile.router);
        console.log('quoterMethod:', method);
        if (fee) console.log('fee:', fee);
      }
      
      // Ramses-specific logging
      if (label.includes('Ramses')) {
        console.log('router:', profile.router);
        console.log('quoterMethod:', method);
        if (fee) {
          console.log('fee:', fee);
          // Check if fee was read from pool (fee was not provided initially but poolAddress was)
          const feeReadFromPool = !traits.fee && traits.family === 'univ3' && traitsWithVariant.variant === 'feeTiered';
          console.log('feeReadFromPool:', feeReadFromPool ? 'true' : 'false');
        }
        if (quote?.aux?.minOutSpot) {
          console.log('minOutSource: spot-derived');
        } else {
          console.log('minOutSource: slippage-applied');
        }
      }
      
      // PRJX-specific logging
      if (label.includes('Project X') || profileKey === 'prjx_v3') {
        console.log('family:', traits.family);
        console.log('variant:', traitsWithVariant.variant || 'unknown');
        if (fee) console.log('fee:', fee);
        console.log('quoterMethod:', method);
        console.log('minOut:', minOut.toString());
        console.log('executor: SwapRouter');
      }
    }
  } else {
    console.log('quote: FAILED');
    if (minOut === 0n) {
      console.log('ERROR: minOut is 0, refusing execution');
      return;
    }
    console.log('minOut:', minOut.toString());
  }

  // Only encode swap if we have an account (PK provided) AND profile family allows execution
  // Use profile.family instead of traits.family to respect DEX_KEY choice
  const execDisabled = profile.meta?.execEnabled === false;
  if (account && walletClient && !execDisabled) {
    try {
      // Refuse execution if minOut is 0
      if (minOut === 0n) {
        console.log('ERROR: minOut is 0, refusing execution');
        return;
      }

      const encodeParams: any = {
        tokenIn, tokenOut, amountIn,
        amountOutMinimum: minOut,
        recipient: account.address,
        deadline,
        fee, tickSpacing, stable
      };
      // Pass poolAddress for tick-spacing pools and dynamic-fee pools (for fee reading)
      if (traits.family === 'univ3' && (traitsWithVariant.variant === 'tickSpacing' || profile.meta?.dynamicFee === true)) {
        encodeParams.poolAddress = pool;
      }
      // Pass quote aux data for minOut fallback
      if (quote) {
        encodeParams.quote = quote;
      }
      const enc = await adapter.encodeSwap(encodeParams);

      console.log('to:', enc.to);
      const calldataLen = (enc.data.length - 2) / 2;
      console.log('calldata.len:', calldataLen);
      
      // UltraSolid-specific logging
      const label = typeof profile.meta?.label === 'string' ? profile.meta.label : '';
      if (label.includes('UltraSolid')) {
        console.log('router:', enc.to);
        console.log('quoterMethod:', quote?.aux?.method || 'unknown');
        if (fee) console.log('fee:', fee);
        console.log('calldataLen:', calldataLen);
      }
      
      // Ramses-specific logging
      if (label.includes('Ramses')) {
        console.log('router:', enc.to);
        console.log('quoterMethod:', quote?.aux?.method || 'unknown');
        if (fee) console.log('fee:', fee);
        console.log('calldataLen:', calldataLen);
      }
      
      // PRJX-specific logging
      if (label.includes('Project X') || profileKey === 'prjx_v3') {
        console.log('router:', enc.to);
        console.log('quoterMethod:', quote?.aux?.method || 'unknown');
        if (fee) console.log('fee:', fee);
        console.log('calldataLen:', calldataLen);
      }

      if (process.env.EXECUTE === 'true') {
        // Check if UR execution is enabled and available
        const urAdapter = useUR && profile.meta?.urEnabled ? getExecutionAdapter({ publicClient, walletClient }, profile) : null;
        const executor = urAdapter ? 'UR' : 'SwapRouter';
        console.log('executor:', executor);
        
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
        
        // Check approval - use UR address if UR is enabled, otherwise use router
        const routerAddress = urAdapter ? (profile.meta?.universalRouter as `0x${string}`) : enc.to;
        const currentAllowance = await publicClient.readContract({
          address: tokenIn,
          abi: ERC20_ABI,
          functionName: 'allowance',
          args: [account.address, routerAddress]
        }) as bigint;
        
        console.log(`Current allowance: ${currentAllowance.toString()}`);
        console.log(`Required allowance: ${amountIn.toString()}`);
        
        if (currentAllowance < amountIn) {
          console.log(`\nApproval needed. Approving ${executor}...`);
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
        // Read balance before swap for realizedOut calculation
        let balanceBefore: bigint | undefined;
        try {
          balanceBefore = await publicClient.readContract({
            address: tokenOut,
            abi: ERC20_ABI,
            functionName: 'balanceOf',
            args: [account.address]
          }) as bigint;
        } catch {
          // If balance read fails, we'll skip realizedOut calculation
        }
        
        try {
          if (urAdapter) {
            // UR execution path
            // Read fee from pool if not already available
            let feeForUR = fee;
            if (!feeForUR && traits.family === 'univ3' && traitsWithVariant.variant === 'feeTiered') {
              try {
                const poolFee = await publicClient.readContract({
                  address: pool,
                  abi: [{ type: 'function', name: 'fee', inputs: [], outputs: [{ type: 'uint24' }] }] as any,
                  functionName: 'fee',
                  args: [] as any
                }) as bigint;
                feeForUR = Number(poolFee);
              } catch {
                // Keep existing fee
              }
            }
            
            const plan: URExecPlan = {
              kind: 'v3_exactIn_single',
              tokenIn,
              tokenOut,
              fee: feeForUR!,
              amountIn,
              amountOutMin: minOut,
              recipient: account.address,
              sqrtPriceLimitX96: 0n,
              deadline: deadline
            };
            
            // Build UR commands/inputs for logging
            const urStrategy = makeURStrategy();
            const { commands, inputs } = urStrategy.build(plan);
            console.log('ur.commandsLen:', (commands.length - 2) / 2);
            console.log('ur.inputsCount:', inputs.length);
            console.log('feeReadFromPool:', !fee && feeForUR ? 'true' : 'false');
            console.log('minOut:', minOut.toString());
            
            // Simulate
            try {
              await urAdapter.simulate(plan);
            } catch (simError: any) {
              const revertReason = decodeRevertReason(simError);
              if (revertReason && revertReason !== simError?.message) {
                console.error('UR Simulation revert reason:', revertReason);
              }
              console.log('UR Simulation failed, but attempting transaction anyway...');
            }
            
            // Execute
            const { hash } = await urAdapter.execute(plan);
            console.log('tx:', hash);
            console.log('Waiting for confirmation...');
            const receipt = await publicClient.waitForTransactionReceipt({ hash });
            console.log('Confirmed in block:', receipt.blockNumber);
            console.log('Status:', receipt.status === 'success' ? 'SUCCESS' : 'FAILED');
            
            // Log realizedOut for UR execution
            const receiptLabel = typeof profile.meta?.label === 'string' ? profile.meta.label : '';
            if ((receiptLabel.includes('UltraSolid') || receiptLabel.includes('Ramses') || receiptLabel.includes('Project X') || profileKey === 'prjx_v3') && receipt.status === 'success' && balanceBefore !== undefined) {
              try {
                // Wait a bit for balance to update
                await new Promise(resolve => setTimeout(resolve, 2000));
                
                const balanceAfter = await publicClient.readContract({
                  address: tokenOut,
                  abi: ERC20_ABI,
                  functionName: 'balanceOf',
                  args: [account.address]
                }) as bigint;
                
                const realizedOut = balanceAfter - balanceBefore;
                console.log('realizedOut:', realizedOut.toString());
                
                if (quote && quote.amountOut > 0n) {
                  const slippageRealized = Number((realizedOut * 10000n - quote.amountOut * 10000n) * 100n / quote.amountOut) / 100;
                  console.log('slippageRealized:', slippageRealized.toFixed(2) + '%');
                }
              } catch {
                // Ignore balance check errors
              }
            }
          } else {
            // Standard SwapRouter execution path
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
            
            // Log realizedOut for UltraSolid, Ramses, and PRJX
            const receiptLabel = typeof profile.meta?.label === 'string' ? profile.meta.label : '';
            if ((receiptLabel.includes('UltraSolid') || receiptLabel.includes('Ramses') || receiptLabel.includes('Project X') || profileKey === 'prjx_v3') && receipt.status === 'success' && balanceBefore !== undefined) {
              try {
                // Wait a bit for balance to update
                await new Promise(resolve => setTimeout(resolve, 2000));
                
                const balanceAfter = await publicClient.readContract({
                  address: tokenOut,
                  abi: ERC20_ABI,
                  functionName: 'balanceOf',
                  args: [account.address]
                }) as bigint;
                
                const realizedOut = balanceAfter - balanceBefore;
                console.log('realizedOut:', realizedOut.toString());
                
                if (quote && quote.amountOut > 0n) {
                  const slippageRealized = Number((realizedOut * 10000n - quote.amountOut * 10000n) * 100n / quote.amountOut) / 100;
                  console.log('slippageRealized:', slippageRealized.toFixed(2) + '%');
                }
              } catch {
                // Ignore balance check errors
              }
            }
          }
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
    if (!execDisabled) {
      console.log('(PK not provided - skipping encode/execute)');
    }
  } else if (execDisabled) {
    if (profile.meta?.execEnabled === false) {
      console.log('(Execution disabled for this DEX variant - quote-only mode)');
    }
  }
}

main().catch(e => { console.error(e); process.exit(1); });
