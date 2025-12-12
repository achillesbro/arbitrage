// Profile lock cache: pool → profileKey
// Prevents profile switching after first successful classification
// Persisted to disk for cross-process consistency

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Store alongside poolTraits.json
const LOCK_FILE = join(__dirname, '../../../../data/profileLocks.json');

// In-memory cache (fast path)
const profileLocks = new Map<string, string>();
let loaded = false;

function ensureDir() {
  const dir = dirname(LOCK_FILE);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function loadFromDisk() {
  if (loaded) return;
  try {
    ensureDir();
    if (existsSync(LOCK_FILE)) {
      const data = JSON.parse(readFileSync(LOCK_FILE, 'utf8'));
      for (const [k, v] of Object.entries(data)) {
        profileLocks.set(k, v as string);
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
    const obj: Record<string, string> = {};
    for (const [k, v] of profileLocks) {
      obj[k] = v;
    }
    writeFileSync(LOCK_FILE, JSON.stringify(obj, null, 2));
  } catch {
    // Ignore write errors
  }
}

export function getLockedProfile(pool: `0x${string}`): string | undefined {
  loadFromDisk();
  return profileLocks.get(pool.toLowerCase());
}

export function setLockedProfile(pool: `0x${string}`, profileKey: string): void {
  loadFromDisk();
  profileLocks.set(pool.toLowerCase(), profileKey);
  saveToDisk();
}

export function clearProfileLock(pool: `0x${string}`): void {
  loadFromDisk();
  profileLocks.delete(pool.toLowerCase());
  saveToDisk();
}
