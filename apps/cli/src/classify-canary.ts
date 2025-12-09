import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, createWalletClient, http, parseUnits, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { getProfileByKey, makeEvmAdapter, classifyPool, ROUTER_PROFILES, getPoolFactory } from '@amm-arb-bot/core';
import { getLockedProfile, setLockedProfile } from '@amm-arb-bot/core';
import type { SwapPlan } from '@amm-arb-bot/core';


const chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC || process.env.HYPEREVM_RPC_URL || ''] } },
});

async function main() {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) throw new Error('RPC or HYPEREVM_RPC_URL environment variable is required');
  const pool = process.env.POOL as `0x${string}`;
  const tokenIn = process.env.TOKEN_IN as `0x${string}`;
  const tokenOut = process.env.TOKEN_OUT as `0x${string}`;
  const decIn = Number(process.env.DEC_IN ?? 6);
  const amountIn = parseUnits(process.env.AMOUNT_IN ?? '5', decIn);

  const publicClient = createPublicClient({ chain, transport: http(rpc) });

  // Classify the pool first to determine the correct DEX profile
  console.log('Classifying pool...');
  const traits = await classifyPool(pool, { rpc, preferCache: process.env.FORCE_RECLASSIFY !== 'true' });
  console.log('Pool traits:', JSON.stringify(traits, null, 2));

  // Profile selection with locking
  let profileKey = process.env.DEX_KEY as string | undefined; // User-provided hint
  const lockedProfile = getLockedProfile(pool);
  
  if (profileKey) {
    // User provided profile hint - use it but verify it matches locked profile if exists
    if (lockedProfile && lockedProfile !== profileKey) {
      throw new Error(`profile_lock_violation: pool ${pool} is locked to profile ${lockedProfile}, but user provided ${profileKey}`);
    }
    // Set lock if not already set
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
    const factory = await getPoolFactory(publicClient, pool);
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
  };

  // Plan and quote
  const { quote, tx, execMeta } = await adapter.planAndQuote(plan);
  console.log('Quote:', {
    amountIn: quote.amountIn.toString(),
    amountOut: quote.amountOut.toString(),
    minOut: quote.minOut.toString(),
    method: quote.method
  });
  console.log('to:', tx.to);
  console.log('dataLen:', (tx.data.length - 2) / 2);

  // Execute if requested
  if (process.env.EXECUTE === 'true') {
    const res = await adapter.execute({ quote, tx, plan, execMeta });
    console.log('EXEC OK:', res.txHash);
    console.log('Waiting for confirmation...');
    const receipt = await publicClient.waitForTransactionReceipt({ hash: res.txHash });
    console.log('Confirmed in block:', receipt.blockNumber);
    console.log('Status:', receipt.status === 'success' ? 'SUCCESS' : 'FAILED');
  }
}

main().catch(e => { console.error(e); process.exit(1); });
