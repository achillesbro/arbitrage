export type TokenMetaHelper = {
  index: number;
  name: string;
  szDecimals: number;
};

export type PairMetaHelper = {
  index: number;
  base: string;
  quote: string;
  assetId: number;
};

export interface ITokenRegistry {
  getTokenBySymbol(sym: string): TokenMetaHelper | undefined;
  getPairBySymbols(base: string, quote: string): PairMetaHelper | undefined;
  /** Optional: enumerate pairs for a base; if not available, derive from universe you already cache */
  pairsForBase?(base: string): PairMetaHelper[];
  /** Optional: enumerate stable-stable pairs */
  pairsForSymbol?(sym: string): PairMetaHelper[];
}

/** Return all quote symbols that list with `base` */
export function getQuotesForBase(reg: ITokenRegistry, base: string): Set<string> {
  const out = new Set<string>();
  const list = reg.pairsForBase?.(base) ?? (reg.pairsForSymbol?.(base) ?? []);
  for (const p of list) if (p.base === base) out.add(p.quote);
  return out;
}

/** Check if a direct stable↔stable edge exists (either orientation) */
export function hasDirectStableEdge(reg: ITokenRegistry, s1: string, s2: string): boolean {
  return !!(reg.getPairBySymbols(s1, s2) || reg.getPairBySymbols(s2, s1));
}
