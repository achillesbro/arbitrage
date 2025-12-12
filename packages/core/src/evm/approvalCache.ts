/**
 * Approval Cache
 * Tracks which token/spender pairs have been approved with MAX_UINT256
 * Persisted to disk to survive restarts
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PublicClient, WalletClient, Address } from 'viem';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const CACHE_FILE = join(__dirname, '../../../../data/approvalCache.json');
const MAX_UINT256 = 2n ** 256n - 1n;

// In-memory cache: "token:spender" -> timestamp of approval
const approvalCache = new Map<string, number>();
let loaded = false;

function ensureDir() {
  const dir = dirname(CACHE_FILE);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function loadFromDisk() {
  if (loaded) return;
  try {
    ensureDir();
    if (existsSync(CACHE_FILE)) {
      const data = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
      for (const [k, v] of Object.entries(data)) {
        approvalCache.set(k, v as number);
      }
    }
  } catch {
    // Ignore errors, start fresh
  }
  loaded = true;
}

function saveToDisk() {
  try {
    ensureDir();
    const obj: Record<string, number> = {};
    for (const [k, v] of approvalCache) {
      obj[k] = v;
    }
    writeFileSync(CACHE_FILE, JSON.stringify(obj, null, 2));
  } catch {
    // Ignore write errors
  }
}

function cacheKey(token: Address, spender: Address): string {
  return `${token.toLowerCase()}:${spender.toLowerCase()}`;
}

/**
 * Check if a token/spender pair is in the approval cache
 */
export function isApprovalCached(token: Address, spender: Address): boolean {
  loadFromDisk();
  return approvalCache.has(cacheKey(token, spender));
}

/**
 * Mark a token/spender pair as approved in the cache
 */
export function cacheApproval(token: Address, spender: Address): void {
  loadFromDisk();
  approvalCache.set(cacheKey(token, spender), Date.now());
  saveToDisk();
}

/**
 * Get all cached approvals for a token
 */
export function getCachedSpenders(token: Address): Address[] {
  loadFromDisk();
  const tokenLower = token.toLowerCase();
  const spenders: Address[] = [];
  for (const key of approvalCache.keys()) {
    if (key.startsWith(tokenLower + ':')) {
      spenders.push(key.split(':')[1] as Address);
    }
  }
  return spenders;
}

/**
 * Clear approval cache for a token (e.g., if approval was revoked)
 */
export function clearApprovalCache(token: Address, spender?: Address): void {
  loadFromDisk();
  if (spender) {
    approvalCache.delete(cacheKey(token, spender));
  } else {
    // Clear all approvals for this token
    const tokenLower = token.toLowerCase();
    for (const key of [...approvalCache.keys()]) {
      if (key.startsWith(tokenLower + ':')) {
        approvalCache.delete(key);
      }
    }
  }
  saveToDisk();
}

// ERC20 ABI for approval
const ERC20_APPROVE_ABI = [
  {
    type: 'function',
    name: 'approve',
    inputs: [
      { name: 'spender', type: 'address' },
      { name: 'amount', type: 'uint256' }
    ],
    outputs: [{ type: 'bool' }],
    stateMutability: 'nonpayable'
  },
  {
    type: 'function',
    name: 'allowance',
    inputs: [
      { name: 'owner', type: 'address' },
      { name: 'spender', type: 'address' }
    ],
    outputs: [{ type: 'uint256' }],
    stateMutability: 'view'
  }
] as const;

/**
 * Pre-approve a token for multiple spenders with MAX_UINT256
 * Only approves spenders not already in cache
 * Returns list of spenders that were approved
 */
export async function preApproveToken({
  publicClient,
  walletClient,
  token,
  owner,
  spenders,
  skipCached = true,
}: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  token: Address;
  owner: Address;
  spenders: Address[];
  skipCached?: boolean;
}): Promise<{ approved: Address[]; skipped: Address[]; failed: Address[] }> {
  loadFromDisk();
  
  const approved: Address[] = [];
  const skipped: Address[] = [];
  const failed: Address[] = [];
  
  if (!walletClient.account) {
    throw new Error('WalletClient has no account');
  }
  
  for (const spender of spenders) {
    // Skip if already cached
    if (skipCached && isApprovalCached(token, spender)) {
      skipped.push(spender);
      continue;
    }
    
    try {
      // Check current allowance
      const allowance = await publicClient.readContract({
        address: token,
        abi: ERC20_APPROVE_ABI,
        functionName: 'allowance',
        args: [owner, spender]
      });
      
      // Skip if already approved with sufficient amount (>= 1e30, effectively infinite)
      if (allowance >= 10n ** 30n) {
        cacheApproval(token, spender);
        skipped.push(spender);
        continue;
      }
      
      // Approve with MAX_UINT256
      const hash = await walletClient.writeContract({
        address: token,
        abi: ERC20_APPROVE_ABI,
        functionName: 'approve',
        args: [spender, MAX_UINT256],
        chain: walletClient.chain,
        account: walletClient.account
      });
      
      // Wait for confirmation
      await publicClient.waitForTransactionReceipt({ hash });
      
      // Cache the approval
      cacheApproval(token, spender);
      approved.push(spender);
      
    } catch (e) {
      console.error(`Failed to approve ${token} for ${spender}:`, e);
      failed.push(spender);
    }
  }
  
  return { approved, skipped, failed };
}

/**
 * Check if approval is needed (not in cache, or verify on-chain)
 */
export async function needsApproval({
  publicClient,
  token,
  owner,
  spender,
  amount,
  trustCache = true,
}: {
  publicClient: PublicClient;
  token: Address;
  owner: Address;
  spender: Address;
  amount: bigint;
  trustCache?: boolean;
}): Promise<boolean> {
  // If cached as infinite approval, trust it
  if (trustCache && isApprovalCached(token, spender)) {
    return false;
  }
  
  // Check on-chain
  const allowance = await publicClient.readContract({
    address: token,
    abi: ERC20_APPROVE_ABI,
    functionName: 'allowance',
    args: [owner, spender]
  });
  
  // If allowance is high enough, cache it
  if (allowance >= 10n ** 30n) {
    cacheApproval(token, spender);
  }
  
  return allowance < amount;
}

