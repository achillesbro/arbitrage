/**
 * Pool Metadata Cache
 * Persists pool token addresses and fee info to avoid repeated RPC calls
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CACHE_FILE = join(__dirname, '../../../../data/poolMetadata.json');

interface PoolMetadata {
  token0: string;
  token1: string;
  fee?: number;
  tickSpacing?: number;
  stable?: boolean;
  lastUpdated: number;
}

// In-memory cache
const metadataCache = new Map<string, PoolMetadata>();
let cacheLoaded = false;

function ensureDataDir(): void {
  const dataDir = dirname(CACHE_FILE);
  if (!existsSync(dataDir)) {
    mkdirSync(dataDir, { recursive: true });
  }
}

function loadCache(): void {
  if (cacheLoaded) return;
  
  try {
    if (existsSync(CACHE_FILE)) {
      const data = JSON.parse(readFileSync(CACHE_FILE, 'utf-8'));
      for (const [key, value] of Object.entries(data)) {
        metadataCache.set(key.toLowerCase(), value as PoolMetadata);
      }
    }
  } catch (e) {
    console.warn('[PoolMetadataCache] Failed to load:', e);
  }
  cacheLoaded = true;
}

function saveCache(): void {
  try {
    ensureDataDir();
    const data: Record<string, PoolMetadata> = {};
    for (const [key, value] of metadataCache) {
      data[key] = value;
    }
    writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn('[PoolMetadataCache] Failed to save:', e);
  }
}

export function getPoolMetadata(pool: string): PoolMetadata | undefined {
  loadCache();
  return metadataCache.get(pool.toLowerCase());
}

export function setPoolMetadata(
  pool: string,
  metadata: Omit<PoolMetadata, 'lastUpdated'>
): void {
  loadCache();
  metadataCache.set(pool.toLowerCase(), {
    ...metadata,
    lastUpdated: Date.now(),
  });
  saveCache();
}

export function hasPoolMetadata(pool: string): boolean {
  loadCache();
  return metadataCache.has(pool.toLowerCase());
}

