#!/usr/bin/env tsx

/**
 * Build best WHYPE route pools per token.
 *
 * Inputs:
 *  - .cache/discovered-pools.json
 *  - .cache/pool-metadata.json
 *
 * Output:
 *  - .cache/whype-route-pools.json mapping token -> pool info
 *
 * Selection rule:
 *  - For each token T, pick the (WHYPE, T) pool with the highest liquidityUsd
 *    (liquidityUsd is derived from discovered-pools initialTvl when available; fallback 0).
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import type { Address } from 'viem';
import { getProfileByKey, type PoolMeta } from '@amm-arb-bot/core';

const CACHE_DIR = resolve(__dirname, '../../../.cache');
const POOLS_CACHE = resolve(CACHE_DIR, 'discovered-pools.json');
const META_CACHE = resolve(CACHE_DIR, 'pool-metadata.json');
const OUT_FILE = resolve(CACHE_DIR, 'whype-route-pools.json');

const WHYPE = '0x5555555555555555555555555555555555555555'.toLowerCase();

type CachedPool = {
  address: string;
  dexId: string;
  baseToken: string;
  quoteToken: string;
  initialTvl?: number;
};

type CachedMeta = {
  address: string;
  family: PoolMeta['family'];
  token0: string;
  token1: string;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;
  stable?: boolean;
  dexId?: string;
};

type WhypeRoutePool = {
  pool: Address;
  dexId: string;
  family: PoolMeta['family'];
  router: Address;
  token0: Address;
  token1: Address;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;
  stable?: boolean;
  /** Which side is WHYPE */
  whypeIsToken0: boolean;
  /** Liquidity proxy used for selection */
  liquidityUsd: number;
};

function hasFlag(k: string): boolean {
  return process.argv.includes(`--${k}`);
}

function ensureCacheDir() {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
}

function loadJson<T>(p: string): T {
  if (!existsSync(p)) throw new Error(`missing_file: ${p}`);
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

function inferRouter(dexId: string, family: PoolMeta['family']): Address {
  const candidates: string[] = [];
  if (family === 'univ3') candidates.push(`${dexId}_v3`, `${dexId}_v3_tick`, dexId);
  if (family === 'univ2') candidates.push(`${dexId}_v2`, dexId);
  if (family === 'algebra') candidates.push(`${dexId}_algebra`, dexId);
  if (family === 'solidly') candidates.push(`${dexId}_solidly`, `${dexId}_v2`, dexId);
  for (const key of candidates) {
    try {
      return getProfileByKey(key).router as Address;
    } catch {}
  }
  throw new Error(`cannot_infer_router: dexId=${dexId} family=${family}`);
}

async function main() {
  if (!hasFlag('build') && !hasFlag('show')) {
    console.log(`
Usage:
  npx tsx apps/cli/src/cache-whype-route-pools.ts --build
  npx tsx apps/cli/src/cache-whype-route-pools.ts --show
`);
    process.exit(1);
  }

  if (hasFlag('show')) {
    if (!existsSync(OUT_FILE)) {
      console.log('No output file yet:', OUT_FILE);
      process.exit(0);
    }
    console.log(readFileSync(OUT_FILE, 'utf8'));
    process.exit(0);
  }

  const pools = loadJson<CachedPool[]>(POOLS_CACHE);
  const metaArr = loadJson<CachedMeta[]>(META_CACHE);
  const metaByPool = new Map(metaArr.map((m) => [m.address.toLowerCase(), m]));

  // liquidity proxy
  const tvlByPool = new Map<string, number>();
  for (const p of pools) {
    tvlByPool.set(p.address.toLowerCase(), Number(p.initialTvl ?? 0));
  }

  const bestByToken = new Map<string, WhypeRoutePool>();

  // non-strict counters (logging only)
  let considered = 0;
  let selected = 0;
  let skippedUnsupported = 0;
  let skippedNoRouter = 0;

  for (const [addr, m] of metaByPool.entries()) {
    considered++;
    const t0 = m.token0.toLowerCase();
    const t1 = m.token1.toLowerCase();
    const whypeIs0 = t0 === WHYPE;
    const whypeIs1 = t1 === WHYPE;
    if (!whypeIs0 && !whypeIs1) continue;
    const other = (whypeIs0 ? t1 : t0).toLowerCase();
    if (other === WHYPE) continue;
    if (!m.dexId) continue;

    // Explicitly skip HybraFinance (router inference not reliable for our executor)
    if (m.dexId === 'hybra-finance') {
      skippedUnsupported++;
      continue;
    }

    const liquidityUsd = tvlByPool.get(addr) ?? 0;
    let router: Address;
    try {
      router = inferRouter(m.dexId, m.family);
    } catch {
      skippedNoRouter++;
      continue;
    }

    const cand: WhypeRoutePool = {
      pool: m.address.toLowerCase() as Address,
      dexId: m.dexId,
      family: m.family,
      router,
      token0: m.token0.toLowerCase() as Address,
      token1: m.token1.toLowerCase() as Address,
      token0Decimals: m.token0Decimals,
      token1Decimals: m.token1Decimals,
      fee: m.fee,
      stable: m.stable,
      whypeIsToken0: whypeIs0,
      liquidityUsd,
    };

    const prev = bestByToken.get(other);
    if (!prev || cand.liquidityUsd > prev.liquidityUsd) {
      if (!prev) selected++;
      bestByToken.set(other, cand);
    }
  }

  const outObj: Record<string, WhypeRoutePool> = {};
  for (const [token, v] of bestByToken.entries()) outObj[token] = v;

  const outCount = Object.keys(outObj).length;
  if (outCount === 0) {
    throw new Error('no valid WHYPE route pools found (all pools unsupported or unknown routers)');
  }

  ensureCacheDir();
  writeFileSync(OUT_FILE, JSON.stringify(outObj, null, 2));
  console.log(
    `WHYPE route pools built: selected=${outCount} | skippedUnsupported=${skippedUnsupported} | skippedNoRouter=${skippedNoRouter} | totalSeen=${considered}`
  );
  console.log(`Wrote ${outCount} WHYPE route pools to: ${OUT_FILE}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});


