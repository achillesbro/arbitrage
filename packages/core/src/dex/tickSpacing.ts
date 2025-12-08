import type { Address } from './types.js';
import IHybraCLPoolV4 from '../abi/IHybraCLPoolV4.json';
import IHybraCLFactoryV4 from '../abi/IHybraCLFactoryV4.json';
import { rl, done } from './io.js';
import { TICK_SPACING_CACHE_TTL_MS, V4_TICK_SPACING_WHITELIST } from './policy.js';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

type CacheEntry = { spacing: number; ts: number };

const MEM = new Map<string, CacheEntry>();

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const FILE = join(__dirname, '../../../../apps/cli/data/tickSpacing.json');

function loadFile() {
  try {
    const raw = readFileSync(FILE, 'utf8');
    const o = JSON.parse(raw);
    for (const [k, v] of Object.entries(o)) MEM.set(k, v as CacheEntry);
  } catch {}
}

function saveFile() {
  const o: Record<string, CacheEntry> = {};
  for (const [k, v] of MEM.entries()) o[k] = v;
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(o, null, 2));
}

loadFile();

export async function getTickSpacing(
  publicClient: any,
  pool: Address,
  factory?: Address,
  token0?: Address,
  token1?: Address
): Promise<number | undefined> {
  const key = pool.toLowerCase();
  const cached = MEM.get(key);
  const now = Date.now();
  if (cached && (now - cached.ts) < TICK_SPACING_CACHE_TTL_MS) return cached.spacing;

  await rl();
  try {
    // direct read
    try {
      const spacing: bigint = await publicClient.readContract({
        address: pool,
        abi: IHybraCLPoolV4 as any,
        functionName: 'tickSpacing',
        args: []
      });
      const s = Number(spacing);
      if (s > 0) {
        MEM.set(key, { spacing: s, ts: now });
        saveFile();
        return s;
      }
    } catch {}

    // factory search fallback
    if (factory && token0 && token1) {
      for (const s of V4_TICK_SPACING_WHITELIST) {
        try {
          const got = await publicClient.readContract({
            address: factory,
            abi: IHybraCLFactoryV4 as any,
            functionName: 'getPool',
            args: [token0, token1, s]
          }) as Address;
          if (got && got.toLowerCase() === key) {
            MEM.set(key, { spacing: s, ts: now });
            saveFile();
            return s;
          }
        } catch {}
      }
    }
    return undefined;
  } finally {
    done();
  }
}
