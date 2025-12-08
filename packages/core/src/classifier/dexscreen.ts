import { z } from 'zod';

const PairSchema = z.object({
  chainId: z.string(),                 // expect 'hyperevm'
  dexId: z.string().optional(),
  pairAddress: z.string(),
  baseToken: z.object({ address: z.string() }),
  quoteToken: z.object({ address: z.string() }),
  // Optional metadata:
  // For some v3 forks Dexscreener exposes fee or type — treat as hints only
  // We won't rely on them blindly.
});

export type DexScreenerPair = z.infer<typeof PairSchema>;

export async function fetchPairsByToken(token: string) {
  const url = `https://api.dexscreener.com/token-pairs/v1/hyperevm/${token}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Dexscreener token fetch failed: ${res.status}`);
  const data = await res.json() as { pairs?: unknown[] };
  const pairs = (data?.pairs ?? []).map((p: any) => PairSchema.parse(p));
  return pairs;
}

export async function fetchPairLatest(chainPairId: string) {
  // chainPairId usually "hyperevm:0xPair"
  const url = `https://api.dexscreener.com/latest/dex/pairs/${chainPairId}`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Dexscreener pair fetch failed: ${res.status}`);
  const data = await res.json() as { pairs?: unknown[] };
  const pairs = (data?.pairs ?? []).map((p: any) => PairSchema.parse(p));
  return pairs;
}
