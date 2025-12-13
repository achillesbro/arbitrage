/**
 * Router Whitelist Cache
 * Caches which routers are whitelisted on a specific arbitrage contract
 * to avoid repeated on-chain checks
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CACHE_FILE = join(__dirname, '../../../../data/routerWhitelist.json');

interface WhitelistEntry {
  allowed: boolean;
  contract: string;  // The arb contract this applies to
  lastUpdated: number;
}

// In-memory cache: Map<"router:contract", WhitelistEntry>
const whitelistCache = new Map<string, WhitelistEntry>();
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
        whitelistCache.set(key.toLowerCase(), value as WhitelistEntry);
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
    const data: Record<string, WhitelistEntry> = {};
    for (const [key, value] of whitelistCache) {
      data[key] = value;
    }
    writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    // Silent fail
  }
}

function cacheKey(router: string, contract: string): string {
  return `${router.toLowerCase()}:${contract.toLowerCase()}`;
}

/**
 * Check if a router is cached as whitelisted for a contract
 * Returns undefined if not cached
 */
export function isRouterWhitelistedCached(router: string, contract: string): boolean | undefined {
  loadCache();
  const key = cacheKey(router, contract);
  const entry = whitelistCache.get(key);
  return entry?.allowed;
}

/**
 * Check if multiple routers are all cached as whitelisted
 */
export function areRoutersWhitelistedCached(routers: string[], contract: string): boolean {
  loadCache();
  for (const router of routers) {
    const cached = isRouterWhitelistedCached(router, contract);
    if (cached !== true) return false;
  }
  return true;
}

/**
 * Cache router whitelist status
 */
export function cacheRouterWhitelist(router: string, contract: string, allowed: boolean): void {
  loadCache();
  const key = cacheKey(router, contract);
  whitelistCache.set(key, {
    allowed,
    contract: contract.toLowerCase(),
    lastUpdated: Date.now(),
  });
  saveCache();
}

/**
 * Batch cache multiple routers
 */
export function cacheRoutersWhitelist(
  entries: Array<{ router: string; allowed: boolean }>,
  contract: string
): void {
  loadCache();
  for (const entry of entries) {
    const key = cacheKey(entry.router, contract);
    whitelistCache.set(key, {
      allowed: entry.allowed,
      contract: contract.toLowerCase(),
      lastUpdated: Date.now(),
    });
  }
  saveCache();
}

/**
 * Clear cache for a specific contract (useful when whitelist changes)
 */
export function clearRouterWhitelistCache(contract?: string): void {
  loadCache();
  if (contract) {
    const contractLower = contract.toLowerCase();
    for (const [key, value] of whitelistCache) {
      if (value.contract === contractLower) {
        whitelistCache.delete(key);
      }
    }
  } else {
    whitelistCache.clear();
  }
  saveCache();
}

