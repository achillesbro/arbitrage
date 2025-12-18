import { createPublicClient, http, defineChain, type PublicClient } from 'viem';
import type { Address } from '../dex/types.js';
import IUniswapV2Pair from '../abi/IUniswapV2Pair.json';
import IUniswapV2Factory from '../abi/IUniswapV2Factory.json';
import ISolidlyPair from '../abi/ISolidlyPair.json';
import IUniswapV3Pool from '../abi/IUniswapV3Pool.json';
import IUniswapV3Factory from '../abi/IUniswapV3Factory.json';
import IHybraCLPool from '../abi/IHybraCLPool.json';
import IHybraCLPoolV4 from '../abi/IHybraCLPoolV4.json';
import IHybraCLFactoryV4 from '../abi/IHybraCLFactoryV4.json';
import IAlgebraPool from '../abi/IAlgebraPool.json';
import { getTickSpacing } from '../dex/tickSpacing.js';
import { rl, done } from '../dex/io.js';
import { codehash, matchesCodehash, POOL_CODEHASH } from './fingerprints.js';
import { V4_TICK_SPACING_WHITELIST } from '../dex/policy.js';
import { DEX_PROFILES } from '../dex/registry.js';

const US_V3_FACTORY = DEX_PROFILES.ultrasolid_v3.factory.toLowerCase();
const US_V2_FACTORY = DEX_PROFILES.ultrasolid_v2.factory.toLowerCase();
const RAMSES_V3_FACTORY = DEX_PROFILES.ramses_v3.factory.toLowerCase();
const RAMSES_V2_FACTORY = DEX_PROFILES.ramses_v2.factory.toLowerCase();
const PRJX_V3_FACTORY = DEX_PROFILES.prjx_v3.factory.toLowerCase();
const NEST_FACTORY = DEX_PROFILES.nest_algebra?.factory?.toLowerCase() || undefined;

// Hybra factory addresses
const HYBRA_V4_FACTORY = '0x32b9dA73215255d50D84FeB51540B75acC1324c2' as Address;
const HYBRA_V3_FACTORY = '0x2dC0Ec0F0db8bAF250eCccF268D7dFbF59346E5E' as Address;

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

// Factory-first classification for PRJX pools
export async function tryPrjxV3(publicClient: PublicClient, poolAddr: Address, profile: any) {
  if (!profile?.factory) return { ok: false };
  
  // token0/token1 identify a CL pool surface
  const t0 = await publicClient.readContract({ address: poolAddr, abi: IUniswapV3Pool, functionName: 'token0', args: [] }).catch(() => null);
  const t1 = await publicClient.readContract({ address: poolAddr, abi: IUniswapV3Pool, functionName: 'token1', args: [] }).catch(() => null);
  if (!t0 || !t1) return { ok: false };

  // direct fee() read confirms UniV3 fee-tiered
  const fee = await publicClient.readContract({ address: poolAddr, abi: IUniswapV3Pool, functionName: 'fee', args: [] }).catch(() => null);
  if (fee == null) return { ok: false };

  // optional factory reverse-lookup (defensive)
  // const viaFactory = await publicClient.readContract({
  //   address: profile.factory, abi: IUniswapV3Factory, functionName: 'getPool', args: [t0, t1, fee]
  // }).catch(() => null);
  // if (!viaFactory || viaFactory.toLowerCase() !== poolAddr.toLowerCase()) return { ok: false };

  return {
    ok: true,
    family: 'univ3' as const,
    traits: { variant: 'feeTiered' as const, tokens: { token0: t0, token1: t1 }, fee: Number(fee) }
  };
}

// Factory-first classification for Nest Exchange (Algebra)
export async function classifyNest(publicClient: PublicClient, poolAddr: Address) {
  if (!NEST_FACTORY) return { ok: false };
  
  const pool = poolAddr.toLowerCase();
  
  // Try to read token0/token1 from pool (Algebra pools have these)
  let token0: Address | undefined;
  let token1: Address | undefined;
  
  try {
    token0 = await publicClient.readContract({
      address: poolAddr,
      abi: IAlgebraPool as any,
      functionName: 'token0',
      args: []
    }) as Address;
    token1 = await publicClient.readContract({
      address: poolAddr,
      abi: IAlgebraPool as any,
      functionName: 'token1',
      args: []
    }) as Address;
  } catch {
    return { ok: false };
  }
  
  if (!token0 || !token1) return { ok: false };
  
  // Verify pool belongs to Nest factory via poolByPair
  try {
    await rl();
    const expectedPool = await publicClient.readContract({
      address: NEST_FACTORY as `0x${string}`,
      abi: IAlgebraPool as any, // Algebra factory uses poolByPair
      functionName: 'poolByPair',
      args: [token0, token1]
    }) as string;
    done();
    
    if (expectedPool?.toLowerCase() === pool) {
      return { ok: true, family: 'algebra' as const };
    }
  } catch {
    done();
    // Try alternative method name (getPair)
    try {
      await rl();
      const expectedPool = await publicClient.readContract({
        address: NEST_FACTORY as `0x${string}`,
        abi: IUniswapV2Factory as any,
        functionName: 'getPair',
        args: [token0, token1]
      }) as string;
      done();
      
      if (expectedPool?.toLowerCase() === pool) {
        return { ok: true, family: 'algebra' as const };
      }
    } catch {
      done();
    }
  }
  
  return { ok: false };
}

// Factory-first classification for Ramses pools
export async function classifyRamses(publicClient: PublicClient, poolAddr: Address) {
  const pool = poolAddr.toLowerCase();
  
  // Try direct pool.factory() read (some V3 forks expose it)
  try {
    const fac = await publicClient.readContract({
      address: poolAddr,
      abi: IUniswapV3Pool as any,
      functionName: 'factory',
      args: []
    }) as string;
    if (fac?.toLowerCase() === RAMSES_V3_FACTORY) {
      // Read the actual fee from the pool (dynamic)
      const fee = await publicClient.readContract({
        address: poolAddr,
        abi: IUniswapV3Pool as any,
        functionName: 'fee',
        args: []
      }) as bigint;
      return { ok: true, family: 'univ3' as const, variant: 'feeTiered' as const, fee: Number(fee) };
    }
  } catch {}
  
  // Reverse lookup (V3): get token0, token1, then factory.getPool(token0, token1, fee)
  try {
    const t0 = await publicClient.readContract({
      address: poolAddr,
      abi: IUniswapV3Pool as any,
      functionName: 'token0',
      args: []
    }) as `0x${string}`;
    const t1 = await publicClient.readContract({
      address: poolAddr,
      abi: IUniswapV3Pool as any,
      functionName: 'token1',
      args: []
    }) as `0x${string}`;
    // Read current fee from the pool (dynamic)
    const fee = await publicClient.readContract({
      address: poolAddr,
      abi: IUniswapV3Pool as any,
      functionName: 'fee',
      args: []
    }) as bigint;
    const got = await publicClient.readContract({
      address: RAMSES_V3_FACTORY as `0x${string}`,
      abi: IUniswapV3Factory as any,
      functionName: 'getPool',
      args: [t0, t1, Number(fee)]
    }) as string;
    if (got?.toLowerCase() === pool) {
      return { ok: true, family: 'univ3' as const, variant: 'feeTiered' as const, fee: Number(fee) };
    }
  } catch {}
  
  // Reverse lookup (V2): token0/1 then factory.getPair
  try {
    const t0 = await publicClient.readContract({
      address: poolAddr,
      abi: IUniswapV2Pair as any,
      functionName: 'token0',
      args: []
    }) as `0x${string}`;
    const t1 = await publicClient.readContract({
      address: poolAddr,
      abi: IUniswapV2Pair as any,
      functionName: 'token1',
      args: []
    }) as `0x${string}`;
    const got = await publicClient.readContract({
      address: RAMSES_V2_FACTORY as `0x${string}`,
      abi: IUniswapV2Factory as any,
      functionName: 'getPair',
      args: [t0, t1]
    }) as string;
    if (got?.toLowerCase() === pool) {
      return { ok: true, family: 'univ2' as const };
    }
  } catch {}
  
  return { ok: false };
}

// Factory-first classification for UltraSolid pools
export async function classifyUltraSolidFast(publicClient: PublicClient, poolOrPair: Address) {
  // Try V3 fast-path: does pool expose token0/token1 + slot0/fee (typical), or can we match via factory.getPool?
  try {
    // Reverse lookup via V3 factory: try common fee tiers
    const fees = [500, 2500, 3000, 10000] as const;
    const t0 = await publicClient.readContract({ address: poolOrPair, abi: IUniswapV3Pool as any, functionName: 'token0', args: [] }).catch(() => undefined);
    const t1 = t0 ? await publicClient.readContract({ address: poolOrPair, abi: IUniswapV3Pool as any, functionName: 'token1', args: [] }).catch(() => undefined) : undefined;
    if (t0 && t1) {
      for (const f of fees) {
        await rl();
        try {
          const got = await publicClient.readContract({
            address: US_V3_FACTORY as `0x${string}`,
            abi: IUniswapV3Factory as any,
            functionName: 'getPool',
            args: [t0 as `0x${string}`, t1 as `0x${string}`, f]
          });
          done();
          if (got && typeof got === 'string' && got.toLowerCase() === poolOrPair.toLowerCase()) {
            return { ok: true, family: 'univ3' as const, variant: 'feeTiered' as const, fee: f };
          }
        } catch {
          done();
        }
      }
    }
  } catch {}

  // Try V2 fast-path via factory.getPair
  try {
    let t0: Address | undefined;
    let t1: Address | undefined;
    try {
      t0 = await publicClient.readContract({ address: poolOrPair, abi: IUniswapV2Pair as any, functionName: 'token0', args: [] }) as Address;
    } catch {
      t0 = undefined;
    }
    if (t0) {
      try {
        t1 = await publicClient.readContract({ address: poolOrPair, abi: IUniswapV2Pair as any, functionName: 'token1', args: [] }) as Address;
      } catch {
        t1 = undefined;
      }
    }
    if (t0 && t1) {
      await rl();
      try {
        const got = await publicClient.readContract({
          address: US_V2_FACTORY as `0x${string}`,
          abi: IUniswapV2Factory as any,
          functionName: 'getPair',
          args: [t0 as `0x${string}`, t1 as `0x${string}`]
        });
        done();
        if (got && typeof got === 'string' && got.toLowerCase() === poolOrPair.toLowerCase()) {
          return { ok: true, family: 'univ2' as const };
        }
      } catch {
        done();
      }
    }
  } catch {}

  return { ok: false };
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

// Probe for V4 tick-spacing pools (factory-first classification)
export async function tryV3TickSpacing(client: PublicClient, pool: Address) {
  try {
    // Fast path: codehash check
    if (POOL_CODEHASH.hybra_v4) {
      const hash = await codehash(client as any, pool);
      if (matchesCodehash(hash, POOL_CODEHASH.hybra_v4)) {
        // Known V4 codehash, proceed with factory check
      }
    }

    // Step 1: Factory-first classification
    let factoryRead = await tryRead(client, pool, IHybraCLPool, 'factory');
    if (!factoryRead.ok) {
      factoryRead = await tryRead(client, pool, IHybraCLPoolV4, 'factory');
    }
    
    let isV4Factory = false;
    let isV3Factory = false;
    
    if (factoryRead.ok) {
      const factoryAddr = (factoryRead.result as string).toLowerCase();
      isV4Factory = factoryAddr === HYBRA_V4_FACTORY.toLowerCase();
      isV3Factory = factoryAddr === HYBRA_V3_FACTORY.toLowerCase();
      
      // If factory matches V4, classify as V4 (tickSpacing variant)
      if (isV4Factory) {
        // Step 2: Confirm with tickSpacing() read (no slot0 needed)
        let tickSpacingRead = await tryRead(client, pool, IHybraCLPool, 'tickSpacing');
        if (!tickSpacingRead.ok) {
          tickSpacingRead = await tryRead(client, pool, IHybraCLPoolV4, 'tickSpacing');
        }
        
        let tickSpacing: number | undefined;
        let via: 'directSpacing' | 'factorySearch' | 'factoryMatch' = 'factoryMatch';
        
        if (tickSpacingRead.ok) {
          tickSpacing = Number(tickSpacingRead.result);
          via = 'directSpacing';
        } else {
          // Factory confirmed V4, but tickSpacing() failed - use factory lookup
          let token0Read = await tryRead(client, pool, IHybraCLPool, 'token0');
          let token1Read = await tryRead(client, pool, IHybraCLPool, 'token1');
          if (!token0Read.ok || !token1Read.ok) {
            token0Read = await tryRead(client, pool, IHybraCLPoolV4, 'token0');
            token1Read = await tryRead(client, pool, IHybraCLPoolV4, 'token1');
          }
          
          if (token0Read.ok && token1Read.ok) {
            const token0 = token0Read.result as Address;
            const token1 = token1Read.result as Address;
            tickSpacing = await getTickSpacing(client as any, pool, HYBRA_V4_FACTORY, token0, token1);
            if (tickSpacing === undefined) {
              tickSpacing = await getTickSpacing(client as any, pool, HYBRA_V4_FACTORY, token1, token0);
            }
            if (tickSpacing !== undefined) {
              via = 'factorySearch';
            }
          }
        }
        
        if (tickSpacing === undefined) {
          // Factory says V4 but can't get tickSpacing - still classify as V4
          tickSpacing = 50; // Default, will be discovered during execution
        }
        
        // Read final pool state
        let token0Read = await tryRead(client, pool, IHybraCLPool, 'token0');
        let token1Read = await tryRead(client, pool, IHybraCLPool, 'token1');
        let liqRead = await tryRead(client, pool, IHybraCLPool, 'liquidity');
        
        if (!token0Read.ok || !token1Read.ok || !liqRead.ok) {
          token0Read = await tryRead(client, pool, IHybraCLPoolV4, 'token0');
          token1Read = await tryRead(client, pool, IHybraCLPoolV4, 'token1');
          liqRead = await tryRead(client, pool, IHybraCLPoolV4, 'liquidity');
        }
        
        if (!token0Read.ok || !token1Read.ok || !liqRead.ok) {
          return { ok: false };
        }
        
        const token0 = token0Read.result as Address;
        const token1 = token1Read.result as Address;
        const liq = liqRead.result as bigint;
        
        return {
          ok: true,
          token0,
          token1,
          tickSpacing,
          variant: 'tickSpacing' as const,
          liquidityOK: liq > 0n
        };
      }
      
      // If factory matches V3, this is not V4
      if (isV3Factory) {
        return { ok: false };
      }
    }
    
    // Step 3: Factory() was unreadable - fall back to factory lookup
    // Read token0/token1 first
    let token0Read = await tryRead(client, pool, IHybraCLPool, 'token0');
    let token1Read = await tryRead(client, pool, IHybraCLPool, 'token1');
    if (!token0Read.ok || !token1Read.ok) {
      token0Read = await tryRead(client, pool, IHybraCLPoolV4, 'token0');
      token1Read = await tryRead(client, pool, IHybraCLPoolV4, 'token1');
    }
    
    if (!token0Read.ok || !token1Read.ok) {
      return { ok: false };
    }
    
    const token0 = token0Read.result as Address;
    const token1 = token1Read.result as Address;
    
    // Try V4 factory lookup with whitelist
    const v4Spacings = [50, 60, 25, 10, 1, 100, 200, 150];
    for (const spacing of v4Spacings) {
      await rl();
      try {
        const poolAddr = await client.readContract({
          address: HYBRA_V4_FACTORY,
          abi: IHybraCLFactoryV4,
          functionName: 'getPool',
          args: [token0, token1, spacing]
        }) as Address;
        done();
        if (poolAddr.toLowerCase() === pool.toLowerCase()) {
          // Found match - read tickSpacing and final state
          let tickSpacingRead = await tryRead(client, pool, IHybraCLPool, 'tickSpacing');
          if (!tickSpacingRead.ok) {
            tickSpacingRead = await tryRead(client, pool, IHybraCLPoolV4, 'tickSpacing');
          }
          const tickSpacing = tickSpacingRead.ok ? Number(tickSpacingRead.result) : spacing;
          
          let liqRead = await tryRead(client, pool, IHybraCLPool, 'liquidity');
          if (!liqRead.ok) {
            liqRead = await tryRead(client, pool, IHybraCLPoolV4, 'liquidity');
          }
          
          if (!liqRead.ok) {
            return { ok: false };
          }
          
          return {
            ok: true,
            token0,
            token1,
            tickSpacing,
            variant: 'tickSpacing' as const,
            liquidityOK: (liqRead.result as bigint) > 0n
          };
        }
      } catch {
        done();
      }
    }
    
    // Try reverse token order
    for (const spacing of v4Spacings) {
      await rl();
      try {
        const poolAddr = await client.readContract({
          address: HYBRA_V4_FACTORY,
          abi: IHybraCLFactoryV4,
          functionName: 'getPool',
          args: [token1, token0, spacing]
        }) as Address;
        done();
        if (poolAddr.toLowerCase() === pool.toLowerCase()) {
          let tickSpacingRead = await tryRead(client, pool, IHybraCLPool, 'tickSpacing');
          if (!tickSpacingRead.ok) {
            tickSpacingRead = await tryRead(client, pool, IHybraCLPoolV4, 'tickSpacing');
          }
          const tickSpacing = tickSpacingRead.ok ? Number(tickSpacingRead.result) : spacing;
          
          let liqRead = await tryRead(client, pool, IHybraCLPool, 'liquidity');
          if (!liqRead.ok) {
            liqRead = await tryRead(client, pool, IHybraCLPoolV4, 'liquidity');
          }
          
          if (!liqRead.ok) {
            return { ok: false };
          }
          
          return {
            ok: true,
            token0,
            token1,
            tickSpacing,
            variant: 'tickSpacing' as const,
            liquidityOK: (liqRead.result as bigint) > 0n
          };
        }
      } catch {
        done();
      }
    }
    
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

export async function tryAlgebra(client: PublicClient, pool: Address) {
  await rl();
  try {
    // Require globalState to succeed - this is unique to Algebra pools
    // V2 pools have token0/token1 but NOT globalState
    // Try token0/token1 first to fail fast if not an Algebra pool
    const token0 = await client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token0', args: [] }).catch(() => null);
    const token1 = token0 ? await client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'token1', args: [] }).catch(() => null) : null;
    
    if (!token0 || !token1) {
      done();
      return { ok: false };
    }
    
    // globalState is the key differentiator - must succeed
    // Use call() instead of readContract() to avoid tuple decoding issues (same as readPoolState)
    const { encodeFunctionData } = await import('viem');
    const gsAbi = [{
      type: 'function',
      name: 'globalState',
      stateMutability: 'view',
      inputs: [],
      outputs: [
        { type: 'uint160' }, // price
        { type: 'int24' },   // tick
        { type: 'uint16' },  // fee
        { type: 'uint16' },  // timepointIndex
        { type: 'uint8' },   // communityFeeToken0
        { type: 'uint8' },   // communityFeeToken1
        { type: 'bool' }     // unlocked
      ]
    }] as const;
    
    const calldata = encodeFunctionData({
      abi: gsAbi,
      functionName: 'globalState',
      args: []
    });
    
    const result = await client.call({
      to: pool,
      data: calldata
    }).catch(() => null);
    
    const liq = await client.readContract({ address: pool, abi: IAlgebraPool, functionName: 'liquidity', args: [] }).catch(() => 0n);
    
    done();
    
    // globalState must succeed for Algebra classification
    if (!result || !result.data || result.data === '0x') {
      return { ok: false };
    }
    return { ok: true, token0: token0 as Address, token1: token1 as Address, liquidityOK: (liq as bigint) > 0n };
  } catch (e) {
    done();
    // If any read fails, it's not an Algebra pool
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
