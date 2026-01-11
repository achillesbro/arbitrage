/**
 * Diagnostic tool to test pool classification and state reading
 * 
 * Usage: npx tsx apps/cli/src/diagnose-pool.ts <poolAddress>
 */

import { config } from 'dotenv';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { dirname as pathDirname } from 'path';
import { createPublicClient, http, defineChain, type Address } from 'viem';
import { classifyPool, type PoolTraits } from '@amm-arb-bot/core';
import IUniswapV2Pair from '@amm-arb-bot/core/src/abi/IUniswapV2Pair.json';
import IUniswapV3Pool from '@amm-arb-bot/core/src/abi/IUniswapV3Pool.json';
import IAlgebraPool from '@amm-arb-bot/core/src/abi/IAlgebraPool.json';

const __filename = fileURLToPath(import.meta.url);
const __dirname = pathDirname(__filename);
config({ path: join(__dirname, '../../../.env') });

const rpc = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL || '';
if (!rpc) {
  throw new Error('RPC URL required. Set ALCHEMY_HYPEREVM_HTTP, RPC, or HYPEREVM_RPC_URL');
}

const poolAddress = process.argv[2] as Address;
if (!poolAddress || !poolAddress.startsWith('0x')) {
  console.error('Usage: npx tsx apps/cli/src/diagnose-pool.ts <poolAddress>');
  process.exit(1);
}

const chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
});

const publicClient = createPublicClient({
  chain,
  transport: http(rpc),
});

async function testClassification(pool: Address): Promise<void> {
  console.log(`\n🔍 Testing classification for ${pool}...\n`);
  
  try {
    const traits = await classifyPool(pool, { rpc, preferCache: false });
    console.log('✅ Classification successful:');
    console.log(JSON.stringify(traits, null, 2));
  } catch (e: any) {
    console.error('❌ Classification failed:');
    console.error(`   Error: ${e.message}`);
    console.error(`   Stack: ${e.stack}`);
    return;
  }
}

async function testStateReading(pool: Address, traits: PoolTraits): Promise<void> {
  console.log(`\n📊 Testing state reading for ${pool} (family: ${traits.family})...\n`);
  
  try {
    if (traits.family === 'univ2') {
      console.log('   Reading V2 state...');
      const [token0, token1, reserves] = await Promise.all([
        publicClient.readContract({
          address: pool,
          abi: IUniswapV2Pair as any,
          functionName: 'token0',
          args: [],
        }),
        publicClient.readContract({
          address: pool,
          abi: IUniswapV2Pair as any,
          functionName: 'token1',
          args: [],
        }),
        publicClient.readContract({
          address: pool,
          abi: IUniswapV2Pair as any,
          functionName: 'getReserves',
          args: [],
        }),
      ]);
      
      const [reserve0, reserve1] = reserves as [bigint, bigint, number];
      console.log('✅ V2 state read successful:');
      console.log(`   token0: ${token0}`);
      console.log(`   token1: ${token1}`);
      console.log(`   reserve0: ${reserve0}`);
      console.log(`   reserve1: ${reserve1}`);
      
    } else if (traits.family === 'univ3') {
      console.log('   Reading V3 state...');
      const [token0, token1, slot0] = await Promise.all([
        publicClient.readContract({
          address: pool,
          abi: IUniswapV3Pool as any,
          functionName: 'token0',
          args: [],
        }),
        publicClient.readContract({
          address: pool,
          abi: IUniswapV3Pool as any,
          functionName: 'token1',
          args: [],
        }),
        publicClient.readContract({
          address: pool,
          abi: IUniswapV3Pool as any,
          functionName: 'slot0',
          args: [],
        }),
      ]);
      
      const sqrtPriceX96 = (slot0 as any)[0] as bigint;
      console.log('✅ V3 state read successful:');
      console.log(`   token0: ${token0}`);
      console.log(`   token1: ${token1}`);
      console.log(`   sqrtPriceX96: ${sqrtPriceX96}`);
      
    } else if (traits.family === 'algebra') {
      console.log('   Reading Algebra state...');
      const [token0, token1, globalState] = await Promise.all([
        publicClient.readContract({
          address: pool,
          abi: IAlgebraPool as any,
          functionName: 'token0',
          args: [],
        }),
        publicClient.readContract({
          address: pool,
          abi: IAlgebraPool as any,
          functionName: 'token1',
          args: [],
        }),
        publicClient.readContract({
          address: pool,
          abi: IAlgebraPool as any,
          functionName: 'globalState',
          args: [],
        }),
      ]);
      
      const sqrtPriceX96 = (globalState as any)[0] as bigint;
      console.log('✅ Algebra state read successful:');
      console.log(`   token0: ${token0}`);
      console.log(`   token1: ${token1}`);
      console.log(`   sqrtPriceX96: ${sqrtPriceX96}`);
      
    } else {
      console.log(`   ⚠️  Unknown family: ${traits.family}`);
    }
  } catch (e: any) {
    console.error('❌ State reading failed:');
    console.error(`   Error: ${e.message}`);
    console.error(`   Stack: ${e.stack}`);
    
    // Try to get more details
    try {
      const code = await publicClient.getBytecode({ address: pool });
      console.log(`   Contract code exists: ${code ? 'yes' : 'no'}`);
      if (code) {
        console.log(`   Code length: ${code.length} bytes`);
      }
    } catch (codeError: any) {
      console.error(`   Failed to check contract code: ${codeError.message}`);
    }
  }
}

async function main() {
  console.log(`\n🔬 Pool Diagnostic Tool\n`);
  console.log(`Pool: ${poolAddress}`);
  console.log(`RPC: ${rpc}\n`);
  
  // Test classification
  let traits: PoolTraits | null = null;
  try {
    traits = await classifyPool(poolAddress, { rpc, preferCache: false });
    console.log('✅ Classification successful');
  } catch (e: any) {
    console.error('❌ Classification failed');
    console.error(`   Error: ${e.message}`);
    console.error(`   Stack: ${e.stack}`);
    process.exit(1);
  }
  
  if (traits) {
    // Test state reading
    await testStateReading(poolAddress, traits);
  }
}

main().catch(e => {
  console.error('Fatal error:', e);
  process.exit(1);
});

