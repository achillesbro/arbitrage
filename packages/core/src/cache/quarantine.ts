/**
 * Quarantine mechanism for bad pools
 * 
 * Pools that fail validation or cause issues are quarantined
 * and excluded from discovery results.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import type { Address } from 'viem';

export interface QuarantineEntry {
  address: `0x${string}`;
  reason: string;
  firstSeenAt: number;  // ms timestamp
  lastSeenAt: number;    // ms timestamp
  count: number;        // how many times this pool was seen with this reason
}

const DEFAULT_QUARANTINE_PATH = '.cache/quarantined-pools.json';

/**
 * Load quarantine file and return as Map
 */
export function loadQuarantine(path: string = DEFAULT_QUARANTINE_PATH): Map<string, QuarantineEntry> {
  const map = new Map<string, QuarantineEntry>();
  
  try {
    const content = readFileSync(path, 'utf-8');
    const data = JSON.parse(content) as { pools?: QuarantineEntry[] };
    
    if (Array.isArray(data.pools)) {
      for (const entry of data.pools) {
        const addr = entry.address.toLowerCase();
        map.set(addr, {
          address: entry.address as `0x${string}`,
          reason: entry.reason,
          firstSeenAt: entry.firstSeenAt,
          lastSeenAt: entry.lastSeenAt,
          count: entry.count,
        });
      }
    }
  } catch (e: any) {
    // File doesn't exist or is invalid - return empty map
    if (e.code !== 'ENOENT') {
      console.warn(`Warning: Failed to load quarantine file ${path}: ${e.message}`);
    }
  }
  
  return map;
}

/**
 * Check if a pool is quarantined
 */
export function isQuarantined(address: Address, quarantineMap: Map<string, QuarantineEntry>): boolean {
  return quarantineMap.has(address.toLowerCase());
}

/**
 * Mark a pool as quarantined (or update existing entry)
 */
export function markQuarantined(
  address: Address,
  reason: string,
  path: string = DEFAULT_QUARANTINE_PATH
): void {
  const addr = address.toLowerCase();
  const now = Date.now();
  
  // Load existing quarantine
  const quarantine = loadQuarantine(path);
  
  // Get or create entry
  const existing = quarantine.get(addr);
  if (existing) {
    // Update existing entry
    existing.reason = reason; // Update reason (may have changed)
    existing.lastSeenAt = now;
    existing.count += 1;
  } else {
    // Create new entry
    quarantine.set(addr, {
      address: address as `0x${string}`,
      reason,
      firstSeenAt: now,
      lastSeenAt: now,
      count: 1,
    });
  }
  
  // Ensure directory exists
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e: any) {
    if (e.code !== 'EEXIST') {
      throw new Error(`Failed to create quarantine directory: ${e.message}`);
    }
  }
  
  // Write updated quarantine
  const entries = Array.from(quarantine.values());
  // Sort by address for deterministic output
  entries.sort((a, b) => a.address.localeCompare(b.address));
  
  writeFileSync(
    path,
    JSON.stringify({ pools: entries }, null, 2) + '\n',
    'utf-8'
  );
}

/**
 * Reset quarantine file (clear all entries)
 */
export function resetQuarantine(path: string = DEFAULT_QUARANTINE_PATH): void {
  // Ensure directory exists
  const dir = dirname(path);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e: any) {
    if (e.code !== 'EEXIST') {
      throw new Error(`Failed to create quarantine directory: ${e.message}`);
    }
  }
  
  // Write empty quarantine
  writeFileSync(
    path,
    JSON.stringify({ pools: [] }, null, 2) + '\n',
    'utf-8'
  );
}

