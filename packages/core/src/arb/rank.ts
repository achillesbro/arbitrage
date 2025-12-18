/**
 * Arbitrage Ranking - filters and ranks candidates
 */
import type { ArbEvalCandidate } from './evaluate.js';

/**
 * Ranking options
 */
export interface RankOptions {
  /** Minimum net profit in bps */
  minProfitBps?: number;
  /** Maximum price impact in bps */
  maxImpactBps?: number;
  /** Maximum number of candidates to return */
  limit?: number;
  /** Sort by: 'profit_usd' | 'profit_bps' | 'spread' */
  sortBy?: 'profit_usd' | 'profit_bps' | 'spread';
}

const DEFAULT_OPTIONS: Required<RankOptions> = {
  minProfitBps: 5,
  maxImpactBps: 500, // 5% max impact
  limit: 50,
  sortBy: 'profit_bps',
};

/**
 * Filter and rank arbitrage candidates
 */
export function rankCandidates(
  candidates: ArbEvalCandidate[],
  options: RankOptions = {}
): ArbEvalCandidate[] {
  const opts = { ...DEFAULT_OPTIONS, ...options };
  
  // Filter
  let filtered = candidates.filter(c => {
    if (c.netProfitBps < opts.minProfitBps) return false;
    // Note: we don't have impact in candidate, could add if needed
    return true;
  });
  
  // Sort
  filtered.sort((a, b) => {
    switch (opts.sortBy) {
      case 'profit_usd':
        return b.netProfitUsd - a.netProfitUsd;
      case 'spread':
        return b.spreadBps - a.spreadBps;
      case 'profit_bps':
      default:
        return b.netProfitBps - a.netProfitBps;
    }
  });
  
  // Limit
  return filtered.slice(0, opts.limit);
}

/**
 * Deduplicate candidates (keep best per pool pair per notional)
 */
export function deduplicateCandidates(candidates: ArbEvalCandidate[]): ArbEvalCandidate[] {
  const seen = new Map<string, ArbEvalCandidate>();
  
  for (const c of candidates) {
    // Key: buy pool + sell pool + notional
    const key = `${c.buy.pool}-${c.sell.pool}-${c.notionalUsd}`;
    const existing = seen.get(key);
    
    if (!existing || c.netProfitBps > existing.netProfitBps) {
      seen.set(key, c);
    }
  }
  
  return Array.from(seen.values());
}

/**
 * Group candidates by pair
 */
export function groupByPair(candidates: ArbEvalCandidate[]): Map<string, ArbEvalCandidate[]> {
  const grouped = new Map<string, ArbEvalCandidate[]>();
  
  for (const c of candidates) {
    const existing = grouped.get(c.pairKey) ?? [];
    existing.push(c);
    grouped.set(c.pairKey, existing);
  }
  
  return grouped;
}

/**
 * Get best candidate per notional size
 */
export function getBestPerNotional(candidates: ArbEvalCandidate[]): Map<number, ArbEvalCandidate> {
  const best = new Map<number, ArbEvalCandidate>();
  
  for (const c of candidates) {
    const existing = best.get(c.notionalUsd);
    if (!existing || c.netProfitBps > existing.netProfitBps) {
      best.set(c.notionalUsd, c);
    }
  }
  
  return best;
}

/**
 * Format candidate for display
 */
export function formatCandidate(c: ArbEvalCandidate): string {
  return [
    `[${c.pairKey}]`,
    `Buy: ${c.buy.pool.slice(0, 10)}... (${c.buy.dexId})`,
    `Sell: ${c.sell.pool.slice(0, 10)}... (${c.sell.dexId})`,
    `Size: $${c.notionalUsd}`,
    `Spread: ${c.spreadBps.toFixed(1)} bps`,
    `Fees: ${c.totalFeeBps.toFixed(1)} bps`,
    `Net: ${c.netProfitBps.toFixed(1)} bps ($${c.netProfitUsd.toFixed(4)})`,
  ].join(' | ');
}

