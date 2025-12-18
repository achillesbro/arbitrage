#!/usr/bin/env tsx

/**
 * Build pairKey -> refPool mapping (simple heuristic).
 *
 * Inputs:
 *  - .cache/discovered-pools.json (provides initialTvl per pool)
 *  - .cache/pool-metadata.json (provides token0/token1 for pairKey)
 *
 * Output:
 *  - .cache/pair-ref-pool.json:
 *    { "0xtokenA-0xtokenB": "0xrefPool", ... }
 *
 * Heuristic:
 *  - Prefer the pool with highest initialTvl (liquidity proxy)
 *  - Fallback: first pool encountered for that pair
 */

import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import type { Address } from 'viem';

const CACHE_DIR = resolve(__dirname, '../../../.cache');
const POOLS_CACHE = resolve(CACHE_DIR, 'discovered-pools.json');
const META_CACHE = resolve(CACHE_DIR, 'pool-metadata.json');
const OUT_FILE = resolve(CACHE_DIR, 'pair-ref-pool.json');

type CachedPool = { address: string; initialTvl?: number };
type CachedMeta = { address: string; token0: string; token1: string };

function hasFlag(k: string): boolean {
  return process.argv.includes(`--${k}`);
}

function ensureCacheDir() {
  if (!existsSync(CACHE_DIR)) mkdirSync(CACHE_DIR, { recursive: true });
}

function pairKey(t0: string, t1: string): string {
  const a = t0.toLowerCase();
  const b = t1.toLowerCase();
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

function loadJson<T>(p: string): T {
  if (!existsSync(p)) throw new Error(`missing_file: ${p}`);
  return JSON.parse(readFileSync(p, 'utf8')) as T;
}

async function main() {
  if (!hasFlag('build') && !hasFlag('show')) {
    console.log(`
Usage:
  npx tsx apps/cli/src/cache-pair-ref-pool.ts --build
  npx tsx apps/cli/src/cache-pair-ref-pool.ts --show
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
  const metas = loadJson<CachedMeta[]>(META_CACHE);

  const tvlByPool = new Map<string, number>();
  for (const p of pools) tvlByPool.set(p.address.toLowerCase(), Number(p.initialTvl ?? 0));

  const best: Record<string, { pool: Address; tvl: number }> = {};

  for (const m of metas) {
    const k = pairKey(m.token0, m.token1);
    const pool = m.address.toLowerCase() as Address;
    const tvl = tvlByPool.get(pool.toLowerCase()) ?? 0;
    const prev = best[k];
    if (!prev || tvl > prev.tvl) best[k] = { pool, tvl };
  }

  const out: Record<string, Address> = {};
  for (const [k, v] of Object.entries(best)) out[k] = v.pool;

  ensureCacheDir();
  writeFileSync(OUT_FILE, JSON.stringify(out, null, 2));
  console.log(`Wrote ${Object.keys(out).length} pairs to: ${OUT_FILE}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});


