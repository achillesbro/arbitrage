import type { Address } from '../dex/types.js';
import type { PoolTraits } from './types.js';
import { loadTraits, saveTraits } from './cache.js';
import { makeProbeClient, tryV3, tryV3TickSpacing, tryAlgebra, trySolidly, tryV2, classifyUltraSolidFast, classifyRamses, tryPrjxV3, classifyNest } from './probes.js';
import { codehash, matchesCodehash, POOL_CODEHASH } from './fingerprints.js';
import { DEX_PROFILES } from '../dex/registry.js';

export interface ClassifyOpts {
  rpc: string;
  preferCache?: boolean;
}

export async function classifyPool(pool: Address, opts: ClassifyOpts): Promise<PoolTraits> {
  const cached = opts.preferCache !== false ? loadTraits(pool) : undefined;
  if (cached) return cached;

  const client = makeProbeClient(opts.rpc);

  // Ramses factory-first fast-path (before generic probes)
  const ramses = await classifyRamses(client, pool);
  if (ramses.ok) {
    if (ramses.family === 'univ3' && ramses.variant === 'feeTiered') {
      // Read full pool state for V3
      const v3 = await tryV3(client, pool);
      if (v3.ok) {
        const traits: PoolTraits = {
          pool,
          family: 'univ3',
          token0: v3.token0!,
          token1: v3.token1!,
          fee: ramses.fee ?? v3.fee,
          variant: 'feeTiered',
          liquidityOK: v3.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    } else if (ramses.family === 'univ2') {
      // Read full pool state for V2
      const v2 = await tryV2(client, pool);
      if (v2.ok) {
        const traits: PoolTraits = {
          pool,
          family: 'univ2',
          token0: v2.token0!,
          token1: v2.token1!,
          liquidityOK: v2.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    }
  }

  // PRJX factory-first fast-path (before generic probes)
  const prjx = DEX_PROFILES.prjx_v3;
  if (prjx) {
    const r = await tryPrjxV3(client, pool, prjx);
    if (r.ok && r.traits) {
      // Read full pool state for V3
      const v3 = await tryV3(client, pool);
      if (v3.ok) {
        const prjxFee = r.traits?.fee;
        const traits: PoolTraits = {
          pool,
          family: 'univ3',
          token0: v3.token0!,
          token1: v3.token1!,
          fee: prjxFee ?? v3.fee,
          variant: 'feeTiered',
          liquidityOK: v3.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    }
  }

  // UltraSolid factory-first fast-path (before generic probes)
  const ultraSolid = await classifyUltraSolidFast(client, pool);
  if (ultraSolid.ok) {
    if (ultraSolid.family === 'univ3' && ultraSolid.variant === 'feeTiered') {
      // Read full pool state for V3
      const v3 = await tryV3(client, pool);
      if (v3.ok) {
        const traits: PoolTraits = {
          pool,
          family: 'univ3',
          token0: v3.token0!,
          token1: v3.token1!,
          fee: ultraSolid.fee ?? v3.fee,
          variant: 'feeTiered',
          liquidityOK: v3.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    } else if (ultraSolid.family === 'univ2') {
      // Read full pool state for V2
      const v2 = await tryV2(client, pool);
      if (v2.ok) {
        const traits: PoolTraits = {
          pool,
          family: 'univ2',
          token0: v2.token0!,
          token1: v2.token1!,
          liquidityOK: v2.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    }
  }

  // Nest Exchange factory-first fast-path (before generic Algebra check)
  const nest = await classifyNest(client, pool);
  if (nest.ok && nest.family === 'algebra') {
    // Read full pool state for Algebra
    const alg = await tryAlgebra(client, pool);
    if (alg.ok) {
      const traits: PoolTraits = {
        pool,
        family: 'algebra',
        token0: alg.token0!,
        token1: alg.token1!,
        liquidityOK: alg.liquidityOK!,
        src: 'onchain',
        ts: Date.now()
      };
      saveTraits(traits);
      return traits;
    }
  }

  // Algebra check (before V3 checks to avoid misclassification)
  // Algebra pools have globalState() which is unique, but V3 checks might match first
  const alg = await tryAlgebra(client, pool);
  if (alg.ok) {
    const traits: PoolTraits = {
      pool,
      family: 'algebra',
      token0: alg.token0!,
      token1: alg.token1!,
      liquidityOK: alg.liquidityOK!,
      src: 'onchain',
      ts: Date.now()
    };
    saveTraits(traits);
    return traits;
  }

  // Fast path: check codehash fingerprints first
  if (POOL_CODEHASH.hybra_v4) {
    const hash = await codehash(client as any, pool);
    if (matchesCodehash(hash, POOL_CODEHASH.hybra_v4)) {
      // Known V4 codehash, proceed directly to V4 probe
      const v3Tick = await tryV3TickSpacing(client, pool);
      if (v3Tick.ok) {
        const traits: PoolTraits = {
          pool,
          family: 'univ3',
          token0: v3Tick.token0!,
          token1: v3Tick.token1!,
          tickSpacing: v3Tick.tickSpacing,
          variant: v3Tick.variant,
          liquidityOK: v3Tick.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    }
  }

  if (POOL_CODEHASH.hybra_v3) {
    const hash = await codehash(client as any, pool);
    if (matchesCodehash(hash, POOL_CODEHASH.hybra_v3)) {
      // Known V3 codehash, proceed directly to V3 probe
      const v3 = await tryV3(client, pool);
      if (v3.ok) {
        const traits: PoolTraits = {
          pool,
          family: 'univ3',
          token0: v3.token0!,
          token1: v3.token1!,
          fee: v3.fee,
          variant: v3.variant,
          liquidityOK: v3.liquidityOK!,
          src: 'onchain',
          ts: Date.now()
        };
        saveTraits(traits);
        return traits;
      }
    }
  }

  // Try V3 tick-spacing first (has tickSpacing() but no fee())
  // Check this before fee-tiered to avoid misclassification
  const v3Tick = await tryV3TickSpacing(client, pool);
  if (v3Tick.ok) {
    const traits: PoolTraits = {
      pool,
      family: 'univ3',
      token0: v3Tick.token0!,
      token1: v3Tick.token1!,
      tickSpacing: v3Tick.tickSpacing,
      variant: v3Tick.variant,
      liquidityOK: v3Tick.liquidityOK!,
      src: 'onchain',
      ts: Date.now()
    };
    saveTraits(traits);
    return traits;
  }

  // Then V3 fee-tiered (has fee())
  const v3 = await tryV3(client, pool);
  if (v3.ok) {
    const traits: PoolTraits = {
      pool,
      family: 'univ3',
      token0: v3.token0!,
      token1: v3.token1!,
      fee: v3.fee,
      variant: v3.variant,
      liquidityOK: v3.liquidityOK!,
      src: 'onchain',
      ts: Date.now()
    };
    saveTraits(traits);
    return traits;
  }
  if (v3Tick.ok) {
    const traits: PoolTraits = {
      pool,
      family: 'univ3',
      token0: v3Tick.token0!,
      token1: v3Tick.token1!,
      tickSpacing: v3Tick.tickSpacing,
      variant: v3Tick.variant,
      liquidityOK: v3Tick.liquidityOK!,
      src: 'onchain',
      ts: Date.now()
    };
    saveTraits(traits);
    return traits;
  }

  // Solidly (stable/volatile)
  const sol = await trySolidly(client, pool);
  if (sol.ok) {
    const traits: PoolTraits = {
      pool,
      family: 'univ2_solidly',
      token0: sol.token0!,
      token1: sol.token1!,
      stable: sol.stable!,
      liquidityOK: sol.liquidityOK!,
      src: 'onchain',
      ts: Date.now()
    };
    saveTraits(traits);
    return traits;
  }

  // Plain V2
  const v2 = await tryV2(client, pool);
  if (v2.ok) {
    const traits: PoolTraits = {
      pool,
      family: 'univ2',
      token0: v2.token0!,
      token1: v2.token1!,
      liquidityOK: v2.liquidityOK!,
      src: 'onchain',
      ts: Date.now()
    };
    saveTraits(traits);
    return traits;
  }

  // If all probes failed, try to get more info for debugging
  let lastError: Error | undefined;
  try {
    // Try a simple call to see if the address is a contract
    const code = await client.getBytecode({ address: pool });
    if (!code || code === '0x') {
      throw new Error(`Pool ${pool} is not a contract (no code at address)`);
    }
  } catch (e) {
    lastError = e instanceof Error ? e : new Error(String(e));
  }

  throw new Error(`Unable to classify pool ${pool}${lastError ? `: ${lastError.message}` : ''}`);
}
