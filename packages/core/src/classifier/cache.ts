import fs from 'node:fs';
import path from 'node:path';
import type { Address } from '../dex/types.js';
import type { PoolTraits } from './types.js';

const CACHE_FILE = path.join(process.cwd(), 'data', 'poolTraits.json');

function ensureFile() {
  const dir = path.dirname(CACHE_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(CACHE_FILE)) fs.writeFileSync(CACHE_FILE, JSON.stringify({}), 'utf-8');
}

export function loadTraits(pool: Address): PoolTraits | undefined {
  ensureFile();
  const obj = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  return obj[pool.toLowerCase()];
}

/**
 * Load all traits from cache file at once (for batch operations)
 */
export function loadAllTraits(): Map<string, PoolTraits> {
  ensureFile();
  const obj = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  const map = new Map<string, PoolTraits>();
  for (const [key, value] of Object.entries(obj)) {
    if (value && typeof value === 'object' && 'pool' in value) {
      map.set(key.toLowerCase(), value as PoolTraits);
    }
  }
  return map;
}

export function saveTraits(t: PoolTraits) {
  ensureFile();
  const obj = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf-8'));
  obj[t.pool.toLowerCase()] = t;
  fs.writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 2), 'utf-8');
}
