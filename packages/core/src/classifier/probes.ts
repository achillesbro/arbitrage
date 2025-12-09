import { createPublicClient, http, defineChain, type PublicClient } from 'viem';
import type { Address } from '../dex/types.js';
import IUniswapV2Pair from '../abi/IUniswapV2Pair.json';
import ISolidlyPair from '../abi/ISolidlyPair.json';
import IUniswapV3Pool from '../abi/IUniswapV3Pool.json';
import IHybraCLPoolV4 from '../abi/IHybraCLPoolV4.json';
import IHybraCLFactoryV4 from '../abi/IHybraCLFactoryV4.json';
import IAlgebraPool from '../abi/IAlgebraPool.json';
import { getTickSpacing } from '../dex/tickSpacing.js';
import { rl, done } from '../dex/io.js';
import { codehash, matchesCodehash, POOL_CODEHASH } from './fingerprints.js';
import { V4_TICK_SPACING_WHITELIST } from '../dex/policy.js';

// Hybra V4 factory address
const HYBRA_V4_FACTORY = '0x32b9dA73215255d50D84FeB51540B75acC1324c2' as Address;

export function makeProbeClient(rpc: string): PublicClient {
  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  return createPublicClient({ chain, transport: http(rpc) });
}

// Helper to try reading a contract function with allowFailure and rate limiting
async function tryRead(client: PublicClient, address: Address, abi: any, functionName: string) {
  await rl();
  try {
    const result = await client.readContract({ address, abi, functionName, args: [] });
    done();
    return { ok: true, result };
  } catch {
    done();
    return { ok: false };
  }
}

// Probe for V3 fee-tiered pools (has fee() function)
export async function tryV3(client: PublicClient, pool: Address) {
  try {
    // Check codehash first for fast path
    if (POOL_CODEHASH.hybra_v3) {
      const hash = await codehash(client as any, pool);
      if (matchesCodehash(hash, POOL_CODEHASH.hybra_v3)) {
        // Fast path: known V3 codehash, proceed with reads
      }
    }

    // Must have slot0 for CL pools
    const slot0Read = await tryRead(client, pool, IUniswapV3Pool, 'slot0');
    if (!slot0Read.ok) return { ok: false };

    await rl();
    try {
      const [token0, token1, fee, liq] = await Promise.all([
        client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'token0', args: [] }),
        client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'token1', args: [] }),
        client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'fee', args: [] }),
        client.readContract({ address: pool, abi: IUniswapV3Pool, functionName: 'liquidity', args: [] }),
      ]);
      done();
      return { 
        ok: true, 
        token0: token0 as Address, 
        token1: token1 as Address, 
        fee: Number(fee), 
        variant: 'feeTiered' as const,
        liquidityOK: (liq as bigint) > 0n 
      };
    } catch {
      done();
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
}

// Probe for V4 tick-spacing pools (has tickSpacing() but no fee())
export async function tryV3TickSpacing(client: PublicClient, pool: Address) {
  try {
    // Check codehash first for fast path
    if (POOL_CODEHASH.hybra_v4) {
      const hash = await codehash(client as any, pool);
      if (matchesCodehash(hash, POOL_CODEHASH.hybra_v4)) {
        // Fast path: known V4 codehash, proceed with reads
      }
    }

    // Must have slot0 for CL pools
    const slot0Read = await tryRead(client, pool, IHybraCLPoolV4, 'slot0');
    if (!slot0Read.ok) return { ok: false };

    // Verify fee() does NOT exist (V4 doesn't have it)
    const feeRead = await tryRead(client, pool, IUniswapV3Pool, 'fee');
    if (feeRead.ok) return { ok: false }; // Has fee(), so it's V3 not V4

    // Try direct tickSpacing read first
    const tickSpacingRead = await tryRead(client, pool, IHybraCLPoolV4, 'tickSpacing');
    let tickSpacing: number | undefined;
    let via: 'directSpacing' | 'factorySearch' | undefined;

    if (tickSpacingRead.ok) {
      tickSpacing = Number(tickSpacingRead.result);
      via = 'directSpacing';
    } else {
      // Factory search fallback - read token0/token1 first
      await rl();
      try {
        const [token0, token1] = await Promise.all([
          client.readContract({ address: pool, abi: IHybraCLPoolV4, functionName: 'token0', args: [] }),
          client.readContract({ address: pool, abi: IHybraCLPoolV4, functionName: 'token1', args: [] })
        ]);
        done();

        // Try factory search with both token orders
        tickSpacing = await getTickSpacing(client as any, pool, HYBRA_V4_FACTORY, token0 as Address, token1 as Address);
        if (tickSpacing === undefined) {
          // Try reverse order
          tickSpacing = await getTickSpacing(client as any, pool, HYBRA_V4_FACTORY, token1 as Address, token0 as Address);
        }
        if (tickSpacing !== undefined) {
          via = 'factorySearch';
        }
      } catch {
        done();
      }
    }

    if (tickSpacing === undefined) return { ok: false };

    // Read final pool state
    await rl();
    try {
      const [token0, token1, liq] = await Promise.all([
        client.readContract({ address: pool, abi: IHybraCLPoolV4, functionName: 'token0', args: [] }),
        client.readContract({ address: pool, abi: IHybraCLPoolV4, functionName: 'token1', args: [] }),
        client.readContract({ address: pool, abi: IHybraCLPoolV4, functionName: 'liquidity', args: [] }),
      ]);
      done();

      // Log classification method (can be removed in production)
      if (typeof console !== 'undefined' && console.debug) {
        console.debug(`V4 pool classified via ${via}, tickSpacing=${tickSpacing}`);
      }

      return { 
        ok: true, 
        token0: token0 as Address, 
        token1: token1 as Address, 
        tickSpacing,
        variant: 'tickSpacing' as const,
        liquidityOK: (liq as bigint) > 0n 
      };
    } catch {
      done();
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }
}

export async function tryAlgebra(client: PublicClient, pool: Address) {
  await rl();
  try {
    // Require globalState to succeed - this is unique to Algebra pools
    // V2 pools have token0/token1 but NOT globalState
    const [token0, token1, gs, liq] = await Promise.all([
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token0', args: [] }),
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token1', args: [] }),
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'globalState', args: [] }),
      client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'liquidity', args: [] }).catch(() => 0n),
    ]);
    done();
    // globalState must succeed for Algebra classification
    if (!gs) {
      return { ok: false };
    }
    return { ok: true, token0: token0 as Address, token1: token1 as Address, liquidityOK: (liq as bigint) > 0n };
  } catch {
    done();
    // If globalState fails, it's not an Algebra pool
    return { ok: false };
  }
}

export async function trySolidly(client: PublicClient, pair: Address) {
  await rl();
  try {
    const [token0, token1, stable, reserves] = await Promise.all([
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'token0', args: [] }),
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'token1', args: [] }),
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'stable', args: [] }),
      client.readContract({ address: pair, abi: ISolidlyPair, functionName: 'getReserves', args: [] }),
    ]);
    done();
    const [r0, r1] = reserves as readonly [bigint, bigint, number];
    return { ok: true, token0: token0 as Address, token1: token1 as Address, stable: !!stable, liquidityOK: r0 > 0n && r1 > 0n };
  } catch {
    done();
    return { ok: false };
  }
}

export async function tryV2(client: PublicClient, pair: Address) {
  await rl();
  try {
    const [token0, token1, reserves] = await Promise.all([
      client.readContract({ address: pair, abi: IUniswapV2Pair, functionName: 'token0', args: [] }),
      client.readContract({ address: pair, abi: IUniswapV2Pair, functionName: 'token1', args: [] }),
      client.readContract({ address: pair, abi: IUniswapV2Pair, functionName: 'getReserves', args: [] }),
    ]);
    done();
    const [r0, r1] = reserves as readonly [bigint, bigint, number];
    return { ok: true, token0: token0 as Address, token1: token1 as Address, liquidityOK: r0 > 0n && r1 > 0n };
  } catch {
    done();
    return { ok: false };
  }
}
