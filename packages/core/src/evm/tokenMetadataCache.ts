/**
 * Token Metadata Cache
 * Persists token symbol and decimals to avoid repeated RPC calls
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CACHE_FILE = join(__dirname, '../../../../data/tokenMetadata.json');

interface TokenMetadata {
  symbol: string;
  decimals: number;
  name?: string;
  lastUpdated: number;
}

// In-memory cache
const metadataCache = new Map<string, TokenMetadata>();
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
        metadataCache.set(key.toLowerCase(), value as TokenMetadata);
      }
    }
  } catch (e) {
    // Silent fail
  }
  cacheLoaded = true;
}

function saveCache(): void {
  try {
    ensureDataDir();
    const data: Record<string, TokenMetadata> = {};
    for (const [key, value] of metadataCache) {
      data[key] = value;
    }
    writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    // Silent fail
  }
}

export function getTokenMetadata(token: string): TokenMetadata | undefined {
  loadCache();
  return metadataCache.get(token.toLowerCase());
}

export function setTokenMetadata(
  token: string,
  metadata: Omit<TokenMetadata, 'lastUpdated'>
): void {
  loadCache();
  metadataCache.set(token.toLowerCase(), {
    ...metadata,
    lastUpdated: Date.now(),
  });
  saveCache();
}

export function hasTokenMetadata(token: string): boolean {
  loadCache();
  return metadataCache.has(token.toLowerCase());
}

/**
 * Get multiple tokens' metadata, returns map of token -> metadata
 * Only returns cached tokens, missing ones will be undefined
 */
export function getTokensMetadata(tokens: string[]): Map<string, TokenMetadata | undefined> {
  loadCache();
  const result = new Map<string, TokenMetadata | undefined>();
  for (const token of tokens) {
    result.set(token.toLowerCase(), metadataCache.get(token.toLowerCase()));
  }
  return result;
}

/**
 * Batch set multiple tokens' metadata
 */
export function setTokensMetadata(
  entries: Array<{ token: string; symbol: string; decimals: number; name?: string }>
): void {
  loadCache();
  for (const entry of entries) {
    metadataCache.set(entry.token.toLowerCase(), {
      symbol: entry.symbol,
      decimals: entry.decimals,
      name: entry.name,
      lastUpdated: Date.now(),
    });
  }
  saveCache();
}

