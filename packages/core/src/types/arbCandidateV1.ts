/**
 * Arbitrage Candidate V1 Shell Type
 * 
 * Structure-only candidate (no calldata, sizing, or deadlines)
 */

import { z } from 'zod';

export const ArbCandidateV1ShellSchema = z.object({
  ts: z.number(),
  chainId: z.literal(999),
  mode: z.literal('loopA_v1_shell'),
  pairKey: z.string(), // "hyperevm:<tokenA>-<tokenB>" canonical
  pool1: z.string().regex(/^0x[a-fA-F0-9]{40}$/), // buy pool
  pool2: z.string().regex(/^0x[a-fA-F0-9]{40}$/), // sell pool
  tokenIn: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  tokenMid: z.string().regex(/^0x[a-fA-F0-9]{40}$/),
  tokenOut: z.string().regex(/^0x[a-fA-F0-9]{40}$/), // must equal tokenIn
  dex1: z.string().optional(),
  dex2: z.string().optional(),
  edgeHintBps: z.number(),
  notes: z.array(z.string()).optional(),
});

export type ArbCandidateV1Shell = z.infer<typeof ArbCandidateV1ShellSchema>;

