/**
 * Pool Health Tracking and Quarantine
 * 
 * Tracks pool health metrics and automatically quarantines pools that fail
 * repeatedly. This prevents wasting RPC calls on broken pools.
 * 
 * Health data is persisted to .cache/pool-health.json
 */
import type { Address } from 'viem';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'fs';
import { dirname } from 'path';

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

/** Number of consecutive failures before quarantine */
export const QUARANTINE_THRESHOLD = 1;

/** Quarantine duration in milliseconds (6 hours default) */
export const QUARANTINE_DURATION_MS = 6 * 60 * 60 * 1000;

/** Maximum quarantine duration (24 hours) */
export const MAX_QUARANTINE_DURATION_MS = 24 * 60 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════════════════════
// TYPES
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Health record for a single pool
 */
export interface PoolHealthRecord {
  /** Pool address (lowercase) */
  address: string;
  /** Number of consecutive failures */
  failCount: number;
  /** Last successful read timestamp */
  lastOkAt: number | null;
  /** Last failure timestamp */
  lastFailAt: number | null;
  /** Quarantine end timestamp (null if not quarantined) */
  disabledUntil: number | null;
  /** Last error message */
  lastError?: string;
  /** Pool family (for debugging) */
  family?: string;
  /** Total successful reads */
  totalOk: number;
  /** Total failed reads */
  totalFail: number;
}

/**
 * Health store containing all pool records
 */
export interface HealthStore {
  version: number;
  updatedAt: number;
  pools: Record<string, PoolHealthRecord>;
}

// ═══════════════════════════════════════════════════════════════════════════════
// IN-MEMORY STORE
// ═══════════════════════════════════════════════════════════════════════════════

let healthStore: HealthStore = {
  version: 1,
  updatedAt: Date.now(),
  pools: {},
};

let healthFilePath: string | null = null;

// ═══════════════════════════════════════════════════════════════════════════════
// PERSISTENCE
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Initialize health tracking with a file path
 */
export function initHealthTracking(filePath: string): void {
  healthFilePath = filePath;
  loadHealthStore();
}

/**
 * Load health store from disk
 */
function loadHealthStore(): void {
  if (!healthFilePath || !existsSync(healthFilePath)) return;
  
  try {
    const data = JSON.parse(readFileSync(healthFilePath, 'utf8'));
    healthStore = data;
  } catch {
    // Start fresh if file is corrupted
    healthStore = { version: 1, updatedAt: Date.now(), pools: {} };
  }
}

/**
 * Save health store to disk
 */
function saveHealthStore(): void {
  if (!healthFilePath) return;
  
  try {
    const dir = dirname(healthFilePath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    healthStore.updatedAt = Date.now();
    writeFileSync(healthFilePath, JSON.stringify(healthStore, null, 2));
  } catch (e) {
    // Silently fail - health tracking is optional
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// HEALTH OPERATIONS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Get or create health record for a pool
 */
function getRecord(address: Address): PoolHealthRecord {
  const key = address.toLowerCase();
  if (!healthStore.pools[key]) {
    healthStore.pools[key] = {
      address: key,
      failCount: 0,
      lastOkAt: null,
      lastFailAt: null,
      disabledUntil: null,
      totalOk: 0,
      totalFail: 0,
    };
  }
  return healthStore.pools[key];
}

/**
 * Record a successful pool read
 */
export function recordSuccess(address: Address, family?: string): void {
  const record = getRecord(address);
  record.failCount = 0;
  record.lastOkAt = Date.now();
  record.disabledUntil = null; // Clear quarantine on success
  record.totalOk++;
  if (family) record.family = family;
  saveHealthStore();
}

/**
 * Record a failed pool read
 */
export function recordFailure(address: Address, error?: string, family?: string): void {
  const record = getRecord(address);
  record.failCount++;
  record.lastFailAt = Date.now();
  record.lastError = error?.slice(0, 200); // Truncate long errors
  record.totalFail++;
  if (family) record.family = family;
  
  // Check if should quarantine
  if (record.failCount >= QUARANTINE_THRESHOLD) {
    // Exponential backoff: 6h, 12h, 24h (capped)
    const backoffMultiplier = Math.min(record.failCount - QUARANTINE_THRESHOLD + 1, 4);
    const duration = Math.min(
      QUARANTINE_DURATION_MS * backoffMultiplier,
      MAX_QUARANTINE_DURATION_MS
    );
    record.disabledUntil = Date.now() + duration;
  }
  
  saveHealthStore();
}

/**
 * Check if a pool is quarantined
 */
export function isQuarantined(address: Address): boolean {
  const record = getRecord(address);
  if (!record.disabledUntil) return false;
  
  // Check if quarantine has expired
  if (Date.now() >= record.disabledUntil) {
    // Quarantine expired - give it another chance
    // Keep failCount so next failure triggers longer quarantine
    record.disabledUntil = null;
    saveHealthStore();
    return false;
  }
  
  return true;
}

/**
 * Get health record for a pool (read-only)
 */
export function getPoolHealth(address: Address): PoolHealthRecord | null {
  const key = address.toLowerCase();
  return healthStore.pools[key] ?? null;
}

/**
 * Get all quarantined pools
 */
export function getQuarantinedPools(): PoolHealthRecord[] {
  const now = Date.now();
  return Object.values(healthStore.pools).filter(
    r => r.disabledUntil && r.disabledUntil > now
  );
}

/**
 * Get all unhealthy pools (high fail rate)
 */
export function getUnhealthyPools(minFailRate: number = 0.5): PoolHealthRecord[] {
  return Object.values(healthStore.pools).filter(r => {
    const total = r.totalOk + r.totalFail;
    if (total < 5) return false; // Need at least 5 attempts
    return r.totalFail / total >= minFailRate;
  });
}

/**
 * Filter pools to exclude quarantined ones
 */
export function filterQuarantined<T extends { address: Address }>(pools: T[]): T[] {
  return pools.filter(p => !isQuarantined(p.address));
}

/**
 * Manually quarantine a pool
 */
export function quarantinePool(address: Address, durationMs: number = QUARANTINE_DURATION_MS): void {
  const record = getRecord(address);
  record.disabledUntil = Date.now() + durationMs;
  record.failCount = QUARANTINE_THRESHOLD; // Ensure it stays quarantined
  saveHealthStore();
}

/**
 * Manually release a pool from quarantine
 */
export function releasePool(address: Address): void {
  const record = getRecord(address);
  record.disabledUntil = null;
  record.failCount = 0;
  saveHealthStore();
}

/**
 * Clear all health data
 */
export function clearHealthData(): void {
  healthStore = { version: 1, updatedAt: Date.now(), pools: {} };
  saveHealthStore();
}

// ═══════════════════════════════════════════════════════════════════════════════
// STATISTICS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Get health statistics
 */
export function getHealthStats(): {
  totalPools: number;
  healthyPools: number;
  quarantinedPools: number;
  unhealthyPools: number;
  avgFailRate: number;
} {
  const pools = Object.values(healthStore.pools);
  const now = Date.now();
  
  const quarantined = pools.filter(r => r.disabledUntil && r.disabledUntil > now);
  const unhealthy = pools.filter(r => {
    const total = r.totalOk + r.totalFail;
    return total >= 5 && r.totalFail / total >= 0.5;
  });
  
  let totalFailRate = 0;
  let countWithData = 0;
  for (const r of pools) {
    const total = r.totalOk + r.totalFail;
    if (total > 0) {
      totalFailRate += r.totalFail / total;
      countWithData++;
    }
  }
  
  return {
    totalPools: pools.length,
    healthyPools: pools.length - quarantined.length - unhealthy.length,
    quarantinedPools: quarantined.length,
    unhealthyPools: unhealthy.length,
    avgFailRate: countWithData > 0 ? totalFailRate / countWithData : 0,
  };
}

/**
 * Format health record for display
 */
export function formatHealthRecord(record: PoolHealthRecord): string {
  const parts = [
    record.address.slice(0, 10) + '...',
    record.family ?? 'unknown',
    `ok:${record.totalOk}`,
    `fail:${record.totalFail}`,
  ];
  
  if (record.disabledUntil) {
    const remaining = Math.max(0, record.disabledUntil - Date.now());
    const hours = Math.floor(remaining / (60 * 60 * 1000));
    const mins = Math.floor((remaining % (60 * 60 * 1000)) / (60 * 1000));
    parts.push(`quarantined:${hours}h${mins}m`);
  }
  
  if (record.lastError) {
    parts.push(`error:${record.lastError.slice(0, 30)}`);
  }
  
  return parts.join(' | ');
}

