import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { createPublicClient, http, defineChain } from 'viem';
import IAlgebraPool from '../../../packages/core/src/abi/IAlgebraPool.json';
import IUniswapV2Pair from '../../../packages/core/src/abi/IUniswapV2Pair.json';

async function testPool(pool: string) {
  const rpc = process.env.RPC || process.env.HYPEREVM_RPC_URL;
  if (!rpc) throw new Error('RPC or HYPEREVM_RPC_URL environment variable is required');
  
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const client = createPublicClient({ chain, transport: http(rpc) });

  console.log(`\n=== Testing pool: ${pool} ===\n`);

  // Test Algebra probe
  console.log('Algebra probe:');
  try {
    const [token0, token1, gs, liq] = await Promise.all([
      client.readContract({ address: pool as `0x${string}`, abi: IAlgebraPool, functionName: 'token0' }),
      client.readContract({ address: pool as `0x${string}`, abi: IAlgebraPool, functionName: 'token1' }),
      client.readContract({ address: pool as `0x${string}`, abi: IAlgebraPool, functionName: 'globalState' }).catch(() => null),
      client.readContract({ address: pool as `0x${string}`, abi: IAlgebraPool, functionName: 'liquidity' }).catch(() => null),
    ]);
    console.log('  ✓ token0:', token0);
    console.log('  ✓ token1:', token1);
    console.log('  ✓ globalState:', gs ? 'SUCCESS' : 'FAILED');
    console.log('  ✓ liquidity:', liq ? liq.toString() : 'FAILED');
    console.log('  → Algebra probe: SUCCESS');
  } catch (e) {
    console.log('  ✗ Algebra probe failed:', e instanceof Error ? e.message : String(e));
  }

  // Test V2 probe
  console.log('\nV2 probe:');
  try {
    const [token0, token1, reserves] = await Promise.all([
      client.readContract({ address: pool as `0x${string}`, abi: IUniswapV2Pair, functionName: 'token0' }),
      client.readContract({ address: pool as `0x${string}`, abi: IUniswapV2Pair, functionName: 'token1' }),
      client.readContract({ address: pool as `0x${string}`, abi: IUniswapV2Pair, functionName: 'getReserves' }),
    ]);
    console.log('  ✓ token0:', token0);
    console.log('  ✓ token1:', token1);
    console.log('  ✓ getReserves:', reserves);
    console.log('  → V2 probe: SUCCESS');
  } catch (e) {
    console.log('  ✗ V2 probe failed:', e instanceof Error ? e.message : String(e));
  }
}

const pool = process.argv[2] || '0xA19EA099AFED76d1cF5F84C6c863365E5798a7CA';
testPool(pool).catch(console.error);
