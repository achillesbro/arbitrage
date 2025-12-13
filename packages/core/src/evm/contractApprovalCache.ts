/**
 * Contract Approval Cache
 * Tracks which tokens have been approved for infinite spending by a contract
 * to all routers, avoiding repeated allowance checks
 */
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CACHE_FILE = join(__dirname, '../../../../data/contractApprovals.json');

interface ApprovalEntry {
  token: string;
  contract: string;
  routers: string[];  // List of routers this token is approved for
  lastUpdated: number;
}

// In-memory cache: Map<"token:contract", ApprovalEntry>
const approvalCache = new Map<string, ApprovalEntry>();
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
        approvalCache.set(key.toLowerCase(), value as ApprovalEntry);
      }
    }
  } catch (e) {
    console.warn('[ContractApprovalCache] Failed to load:', e);
  }
  cacheLoaded = true;
}

function saveCache(): void {
  try {
    ensureDataDir();
    const data: Record<string, ApprovalEntry> = {};
    for (const [key, value] of approvalCache) {
      data[key] = value;
    }
    writeFileSync(CACHE_FILE, JSON.stringify(data, null, 2));
  } catch (e) {
    console.warn('[ContractApprovalCache] Failed to save:', e);
  }
}

function cacheKey(token: string, contract: string): string {
  return `${token.toLowerCase()}:${contract.toLowerCase()}`;
}

/**
 * Check if a token is approved for a specific router by a contract
 */
export function isContractApprovalCached(
  token: string,
  contract: string,
  router: string
): boolean {
  loadCache();
  const key = cacheKey(token, contract);
  const entry = approvalCache.get(key);
  if (!entry) return false;
  return entry.routers.some(r => r.toLowerCase() === router.toLowerCase());
}

/**
 * Check if a token is approved for ALL specified routers by a contract
 */
export function isContractApprovedForAllRouters(
  token: string,
  contract: string,
  routers: string[]
): boolean {
  loadCache();
  const key = cacheKey(token, contract);
  const entry = approvalCache.get(key);
  if (!entry) return false;
  
  const cachedRouters = new Set(entry.routers.map(r => r.toLowerCase()));
  return routers.every(r => cachedRouters.has(r.toLowerCase()));
}

/**
 * Mark a token as approved for specific routers by a contract
 */
export function cacheContractApproval(
  token: string,
  contract: string,
  routers: string[]
): void {
  loadCache();
  const key = cacheKey(token, contract);
  const existing = approvalCache.get(key);
  
  const existingRouters = new Set(existing?.routers.map(r => r.toLowerCase()) || []);
  for (const router of routers) {
    existingRouters.add(router.toLowerCase());
  }
  
  approvalCache.set(key, {
    token: token.toLowerCase(),
    contract: contract.toLowerCase(),
    routers: Array.from(existingRouters),
    lastUpdated: Date.now(),
  });
  saveCache();
}

/**
 * Clear approval cache for a token/contract pair
 */
export function clearContractApprovalCache(token: string, contract: string): void {
  loadCache();
  const key = cacheKey(token, contract);
  approvalCache.delete(key);
  saveCache();
}

