import { createPublicClient, http, defineChain, type PublicClient } from 'viem';
import type { Address } from '../dex/types.js';
import IUniswapV2Pair from '../abi/IUniswapV2Pair.json';
import ISolidlyPair from '../abi/ISolidlyPair.json';
import IUniswapV3Pool from '../abi/IUniswapV3Pool.json';
import IAlgebraPool from '../abi/IAlgebraPool.json';

export function makeProbeClient(rpc: string): PublicClient {
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  return createPublicClient({ chain, transport: http(rpc) });
}

export async function tryV3(client: PublicClient, pool: Address) {
  try {
    const [token0, token1, fee, slot0, liq] = await Promise.all([
      client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'token0' }),
      client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'token1' }),
      client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'fee' }),
      client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'slot0' }),
      client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'liquidity' }),
    ]);
    return { ok: true, token0: token0 as Address, token1: token1 as Address, fee: Number(fee), liquidityOK: (liq as bigint) > 0n };
  } catch {
    return { ok: false };
  }
}

export async function tryAlgebra(client: PublicClient, pool: Address) {
  try {
    const [token0, token1, gs, liq] = await Promise.all([
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token0' }),
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token1' }),
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'globalState' }),
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'liquidity' }),
    ]);
    return { ok: true, token0: token0 as Address, token1: token1 as Address, liquidityOK: (liq as bigint) > 0n };
  } catch (e) {
    // Algebra pools might not have all functions, try a simpler probe
    try {
      const [token0, token1] = await Promise.all([
        client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token0' }),
        client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token1' }),
      ]);
      // If we can read token0/token1, it's likely an Algebra pool
      const liq = await client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'liquidity' }).catch(() => 0n);
      return { ok: true, token0: token0 as Address, token1: token1 as Address, liquidityOK: (liq as bigint) > 0n };
    } catch {
      return { ok: false };
    }
  }
}

export async function trySolidly(client: PublicClient, pair: Address) {
  try {
    const [token0, token1, stable, reserves] = await Promise.all([
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'token0' }),
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'token1' }),
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'stable' }),
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'getReserves' }),
    ]);
    const [r0, r1] = reserves as readonly [bigint, bigint, number];
    return { ok: true, token0: token0 as Address, token1: token1 as Address, stable: !!stable, liquidityOK: r0 > 0n && r1 > 0n };
  } catch {
    return { ok: false };
  }
}

export async function tryV2(client: PublicClient, pair: Address) {
  try {
    const [token0, token1, reserves] = await Promise.all([
      client.readContract({ address: pair, abi: IUniswapV2Pair, functionName: 'token0' }),
      client.readContract({ address: pair, abi: IUniswapV2Pair, functionName: 'token1' }),
      client.readContract({ address: pair, abi: IUniswapV2Pair, functionName: 'getReserves' }),
    ]);
    const [r0, r1] = reserves as readonly [bigint, bigint, number];
    return { ok: true, token0: token0 as Address, token1: token1 as Address, liquidityOK: r0 > 0n && r1 > 0n };
  } catch {
    return { ok: false };
  }
}
