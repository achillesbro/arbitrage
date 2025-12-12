import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, parseUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getProfileByKey, makeEvmAdapter, classifyPool, ROUTER_PROFILES, getPoolFactory, waitForTxWs, isApprovalCached } from '@amm-arb-bot/core';
import { getLockedProfile, setLockedProfile } from '@amm-arb-bot/core';
import type { SwapPlan } from '@amm-arb-bot/core';
import { DaemonClient } from '@arb/hypercore';

const WS_CONFIRM = process.env.WS_CONFIRM === 'true';
const USE_DAEMON = process.env.USE_DAEMON !== 'false'; // Default to true
const TRUST_APPROVAL_CACHE = process.env.TRUST_APPROVAL_CACHE !== 'false'; // Default to true
const ALCHEMY_WS = process.env.ALCHEMY_HYPEREVM_WS || '';
const ALCHEMY_HTTP = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || '';


const chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC || process.env.HYPEREVM_RPC_URL || ''] } },
});

function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms.toFixed(0)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

async function main() {
  const startTime = Date.now();
  const timings: Record<string, number> = {};
  
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) throw new Error('RPC or HYPEREVM_RPC_URL environment variable is required');
  const pool = process.env.POOL as `0x${string}`;
  const tokenIn = process.env.TOKEN_IN as `0x${string}`;
  const tokenOut = process.env.TOKEN_OUT as `0x${string}`;
  const decIn = Number(process.env.DEC_IN ?? 6);
  const amountIn = parseUnits(process.env.AMOUNT_IN ?? '5', decIn);

  const publicClient = createPublicClient({ chain, transport: http(rpc) });

  // Classify the pool first to determine the correct DEX profile
  const classifyStart = Date.now();
  console.log('Classifying pool...');
  const traits = await classifyPool(pool, { rpc, preferCache: process.env.FORCE_RECLASSIFY !== 'true' });
  timings.classification = Date.now() - classifyStart;
  console.log('Pool traits:', JSON.stringify(traits, null, 2));
  console.log(`[TIMING] Classification: ${formatDuration(timings.classification)}`);

  // Profile selection with locking
  const profileStart = Date.now();
  let profileKey = process.env.DEX_KEY as string | undefined; // User-provided hint
  const lockedProfile = getLockedProfile(pool);
  
  if (profileKey) {
    // User provided DEX_KEY - skip factory read entirely
    console.log(`[FAST] Using provided DEX_KEY: ${profileKey} (skipping factory read)`);
    if (lockedProfile && lockedProfile !== profileKey) {
      throw new Error(`profile_lock_violation: pool ${pool} is locked to profile ${lockedProfile}, but user provided ${profileKey}`);
    }
    if (!lockedProfile) {
      setLockedProfile(pool, profileKey);
    }
  } else if (lockedProfile) {
    // Use locked profile
    profileKey = lockedProfile;
    console.log(`Using locked profile: ${profileKey}`);
  } else {
    // Auto-select and lock
    // Get factory address from pool to match the correct profile
    const factoryStart = Date.now();
    const factory = await getPoolFactory(publicClient, pool);
    timings.factoryRead = Date.now() - factoryStart;
    console.log(`Pool factory: ${factory}`);
    
    // Match profile by factory address first (most accurate)
    const factoryMatch = ROUTER_PROFILES.find(p => 
      p.factory && p.factory.toLowerCase() === factory.toLowerCase()
    );
    
    if (factoryMatch) {
      profileKey = factoryMatch.key;
      console.log(`Auto-selected DEX profile by factory: ${profileKey}`);
    } else {
      // Fallback: match by family and variant
      const matchingProfiles = ROUTER_PROFILES.filter(p => {
        if (p.family !== traits.family) return false;
        if (traits.family === 'univ3') {
          const variant = traits.variant;
          const profileVariant = p.meta?.variant;
          if (variant === 'feeTiered' && profileVariant === 'feeTiered') return true;
          if (variant === 'tickSpacing' && profileVariant === 'tickSpacing') return true;
          if (!variant && !profileVariant) return true; // default V3
        }
        return true;
      });
      
      if (matchingProfiles.length > 0) {
        profileKey = matchingProfiles[0].key;
        console.log(`Auto-selected DEX profile by family/variant: ${profileKey}`);
      } else {
        throw new Error(`No matching DEX profile found for factory: ${factory}, family: ${traits.family}, variant: ${traits.variant}`);
      }
    }
    
    // Lock the profile
    setLockedProfile(pool, profileKey);
    console.log(`Profile locked: ${pool} → ${profileKey}`);
  }
  timings.profileSelection = Date.now() - profileStart;
  console.log(`[TIMING] Profile selection: ${formatDuration(timings.profileSelection)}${timings.factoryRead ? ` (factory read: ${formatDuration(timings.factoryRead)})` : ''}`);

  const profile = getProfileByKey(profileKey);
  console.log(`Using DEX profile: ${profileKey} (${profile.name})`);

  // PK is optional for testing (only needed for execution)
  const pk = process.env.PK || process.env.PRIVATE_KEY;
  if (!pk) {
    throw new Error('PK or PRIVATE_KEY environment variable is required for execution');
  }
  const account = privateKeyToAccount(pk as `0x${string}`);
  const walletClient = createWalletClient({ account, chain, transport: http(rpc) });

  // Create unified adapter
  const adapter = makeEvmAdapter({ publicClient, walletClient }, profile, rpc);

  // Build swap plan - include fee/tickSpacing from classification if available
  // Fast mode flags to skip redundant checks for known-good swaps
  const fastMode = process.env.FAST_MODE === 'true';
  // Check if approval is already cached (saves RPC call later)
  const selectedProfile = getProfileByKey(profileKey);
  const routerAddress = selectedProfile?.router;
  const approvalCached = routerAddress ? isApprovalCached(tokenIn, routerAddress) : false;
  
  const plan: SwapPlan = {
    familyKey: profileKey,
    pool,
    tokenIn,
    tokenOut,
    amount: amountIn,
    side: 'exactIn',
    recipient: account.address as `0x${string}`,
    slippageBps: Number(process.env.SLIPPAGE_BPS ?? 100),
    deadlineSec: Number(process.env.DEADLINE_SEC ?? 60),
    ...(traits.fee !== undefined && { fee: traits.fee }),
    ...(traits.tickSpacing !== undefined && { tickSpacing: traits.tickSpacing }),
    // Fast mode: skip redundant validations for pre-approved, locked profiles
    ...(fastMode && {
      skipFactoryValidation: true,  // Profile is locked, factory is known valid
      skipApprovalCheck: approvalCached && TRUST_APPROVAL_CACHE,  // Only skip if cached!
      skipSimulation: true,         // Skip eth_call simulation
    }),
  };
  
  if (fastMode) {
    console.log(`[FAST MODE] Factory validation: skip, Approval: ${approvalCached ? 'cached ✅' : 'will check'}, Simulation: skip`);
  }

  // Connect to daemon early (for parallel prefetch)
  let daemon: DaemonClient | null = null;
  let prefetchedNonce: number | undefined;
  let prefetchedGasPrice: bigint | undefined;
  let prefetchedPriorityFee: bigint | undefined;
  
  if (fastMode && USE_DAEMON && process.env.EXECUTE === 'true') {
    try {
      daemon = new DaemonClient();
      await daemon.connect();
    } catch (e) {
      console.log('[DAEMON] Not available for prefetch, will use RPC');
    }
  }

  // Plan and quote (+ parallel prefetch of nonce/gas if daemon available)
  const quoteStart = Date.now();
  
  const quotePromise = adapter.planAndQuote(plan);
  
  // Parallel prefetch if daemon is connected
  const prefetchPromise = daemon ? (async () => {
    const prefetchStart = Date.now();
    try {
      const [nonceResult, gasResult] = await Promise.all([
        daemon!.evmGetNextNonce(account.address),
        daemon!.evmGetGasPrice(),
      ]);
      prefetchedNonce = nonceResult;
      if (gasResult) {
        prefetchedGasPrice = BigInt(gasResult.gasPrice);
        prefetchedPriorityFee = 1_000_000_000n; // 1 gwei
      }
      console.log(`[PREFETCH] Nonce: ${prefetchedNonce}, Gas: ${prefetchedGasPrice?.toString() ?? 'N/A'} (${Date.now() - prefetchStart}ms)`);
    } catch (e: any) {
      console.log(`[PREFETCH] Failed: ${e.message}`);
    }
  })() : Promise.resolve();
  
  // Wait for both quote and prefetch
  const [quoteResult] = await Promise.all([quotePromise, prefetchPromise]);
  const { quote, tx, execMeta } = quoteResult;
  
  timings.quote = Date.now() - quoteStart;
  console.log('Quote:', {
    amountIn: quote.amountIn.toString(),
    amountOut: quote.amountOut.toString(),
    minOut: quote.minOut.toString(),
    method: quote.method
  });
  console.log('to:', tx.to);
  console.log('dataLen:', (tx.data.length - 2) / 2);
  console.log(`[TIMING] Quote/Plan (+ parallel prefetch): ${formatDuration(timings.quote)}`);

  // Execute if requested
  if (process.env.EXECUTE === 'true') {
    // Pre-execution: check allowance (skip in fast mode since adapter skips it too)
    if (!fastMode) {
      const allowanceStart = Date.now();
      const allowance = await publicClient.readContract({
        address: plan.tokenIn,
        abi: [{ type: 'function', name: 'allowance', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }], stateMutability: 'view' }] as const,
        functionName: 'allowance',
        args: [plan.recipient, tx.to]
      }) as bigint;
      timings.allowanceCheck = Date.now() - allowanceStart;
      console.log(`[TIMING] Allowance check: ${formatDuration(timings.allowanceCheck)} (current: ${allowance >= plan.amount ? '✅ sufficient' : '❌ needs approval'})`);
    }
    
    // Add prefetched values to plan for execution
    const execPlan = {
      ...plan,
      prefetchedNonce,
      prefetchedGasPrice,
      prefetchedPriorityFee,
    };
    
    const execStart = Date.now();
    const res = await adapter.execute({ quote, tx, plan: execPlan, execMeta });
    timings.execution = Date.now() - execStart;
    
    // Notify daemon that tx was sent (for nonce tracking)
    if (daemon && prefetchedNonce !== undefined) {
      daemon.evmMarkTxSent(account.address).catch(() => {});
    }
    console.log('EXEC OK:', res.txHash);
    console.log(`[TIMING] Execution (${fastMode && prefetchedNonce !== undefined ? 'prefetched nonce+gas' : fastMode ? 'send only' : 'approval+sim+send'}): ${formatDuration(timings.execution)}`);
    
    const confirmStart = Date.now();
    
    let receipt: any;
    let confirmMethod = 'http';
    let daemonUsed = false;
    
    // Try daemon's hot WS first (fastest) - reuse existing connection if available
    if (WS_CONFIRM && USE_DAEMON) {
      try {
        // Connect if not already connected
        if (!daemon) {
          daemon = new DaemonClient();
          await daemon.connect();
        }
        const evmReady = await daemon.isEvmWsReady();
        
        if (evmReady) {
          console.log('Waiting for confirmation (daemon hot WS)...');
          const daemonResult = await daemon.evmWaitForTx(res.txHash, 30_000);
          receipt = {
            blockNumber: BigInt(daemonResult.receipt.blockNumber),
            transactionHash: daemonResult.receipt.transactionHash,
            status: daemonResult.receipt.status,
            gasUsed: BigInt(daemonResult.receipt.gasUsed),
          };
          confirmMethod = 'daemon_ws';
          daemonUsed = true;
          console.log(`[DAEMON] Confirm time: ${daemonResult.confirmTime}ms`);
          
          // Update nonce tracking in daemon
          if (prefetchedNonce !== undefined) {
            daemon.evmMarkTxConfirmed(account.address, prefetchedNonce).catch(() => {});
          }
        }
      } catch (e: any) {
        console.log(`[DAEMON] Not available: ${e.message}, falling back...`);
      }
    }
    
    // Fallback to local cold WS
    if (!daemonUsed && WS_CONFIRM && ALCHEMY_WS) {
      console.log('Waiting for confirmation (cold WS)...');
      const wsResult = await waitForTxWs(res.txHash, {
        wsUrl: ALCHEMY_WS,
        httpUrl: ALCHEMY_HTTP,
        timeoutMs: 30_000
      });
      receipt = wsResult.receipt;
      confirmMethod = `cold_ws (${wsResult.method})`;
      console.log(`[WS] Blocks waited: ${wsResult.blocksWaited}, method: ${wsResult.method}`);
    }
    
    // Final fallback: HTTP polling
    if (!receipt) {
      console.log('Waiting for confirmation (HTTP polling)...');
      receipt = await publicClient.waitForTransactionReceipt({ hash: res.txHash });
      confirmMethod = 'http';
    }
    
    // Cleanup daemon connection
    if (daemon) {
      daemon.disconnect();
    }
    
    timings.confirmation = Date.now() - confirmStart;
    console.log('Confirmed in block:', receipt.blockNumber);
    console.log('Status:', receipt.status === 'success' ? 'SUCCESS' : 'FAILED');
    console.log(`[TIMING] Confirmation (${confirmMethod}): ${formatDuration(timings.confirmation)}`);
  }
  
  // Summary
  const totalTime = Date.now() - startTime;
  console.log('\n[TIMING SUMMARY]');
  console.log('─'.repeat(50));
  for (const [step, ms] of Object.entries(timings)) {
    const pct = ((ms / totalTime) * 100).toFixed(1);
    console.log(`  ${step.padEnd(20)} ${formatDuration(ms).padStart(8)} (${pct}%)`);
  }
  console.log('─'.repeat(50));
  console.log(`  ${'TOTAL'.padEnd(20)} ${formatDuration(totalTime).padStart(8)}`);
}

main().catch(e => { console.error(e); process.exit(1); });
