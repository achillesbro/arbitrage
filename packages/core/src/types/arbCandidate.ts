export type ArbCandidateMode = 'loopA_proactive' | 'loopB_reactive';

export type ArbStep = {
  target: `0x${string}`;
  /** bigint serialized base-10 */
  value: string;
  /** calldata */
  data: `0x${string}`;
};

export type SwapLegPlan = {
  kind: 'fund' | 'arb1' | 'arb2' | 'settle';
  pool: `0x${string}`;
  profileKey: string; // Required for adapter parity encoding
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  fee?: number;
  stable?: boolean;
};

export type ArbPlan = {
  legs: SwapLegPlan[]; // Order matches steps order (swap steps only, excludes implicit wrap/unwrap)
};

/**
 * Step-based candidate schema written to `.cache/candidates.json` and consumable by:
 * - Loop A (batch scanner)
 * - Loop B (reactive scanner)
 * - CLI + daemon execution
 *
 * All bigint amounts are encoded as base-10 strings to keep JSON stable.
 */
export type ArbCandidate = {
  ts: number;
  mode: ArbCandidateMode;

  /** Canonical pair key, e.g. `hyperevm:tokenA-tokenB` */
  pairKey: string;

  /** Optional reference pool for this pair (Loop A distortion guard / Loop B pairing). */
  refPool?: `0x${string}`;

  /** msg.value raw (HYPE wei) */
  amountHypeIn: string;

  /** min profit in native HYPE wei */
  minHypeProfit: string;

  /** Unix seconds deadline (passed to arb contract). */
  deadline: number;

  /** Atomic steps executed by the arb contract. */
  steps: ArbStep[];

  /** High-level plan metadata for rebuilding candidates at different sizes. */
  plan: ArbPlan;

  // Diagnostics / ranking
  netProfitBps: number;
  netProfitUsd: number;
  gasUsd: number;

  notes?: string[];
};


