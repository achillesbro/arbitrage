import type { Address } from '../dex/types.js';

// Codehash fingerprints for known pool implementations
// Populate by reading extcodehash from known pools
export const POOL_CODEHASH: Record<string, `0x${string}`> = {
  // TODO: Populate these by reading from known pools
  // hybra_v3: '0x<fill-from-known-V3-pool-extcodehash>',
  // hybra_v4: '0x<fill-from-known-V4-pool-extcodehash>',
};

export async function codehash(publicClient: any, addr: Address): Promise<`0x${string}` | undefined> {
  try {
    // viem doesn't have getCodeHash, so we use getBytecode and hash it
    const code = await publicClient.getBytecode({ address: addr });
    if (!code || code === '0x') return undefined;
    
    // Simple hash of code (in production, use keccak256)
    const { keccak256, toBytes } = await import('viem');
    return keccak256(toBytes(code));
  } catch {
    return undefined;
  }
}

export function matchesCodehash(hash: `0x${string}` | undefined, expected: `0x${string}` | undefined): boolean {
  if (!hash || !expected) return false;
  return hash.toLowerCase() === expected.toLowerCase();
}
