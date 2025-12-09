// In-memory profile lock cache: pool → profileKey
// Prevents profile switching after first successful classification

const profileLocks = new Map<string, string>();

export function getLockedProfile(pool: `0x${string}`): string | undefined {
  return profileLocks.get(pool.toLowerCase());
}

export function setLockedProfile(pool: `0x${string}`, profileKey: string): void {
  profileLocks.set(pool.toLowerCase(), profileKey);
}

export function clearProfileLock(pool: `0x${string}`): void {
  profileLocks.delete(pool.toLowerCase());
}
