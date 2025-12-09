import { ENABLE_MULTICALL, MAX_INFLIGHT_READS, MIN_BATCH_DELAY_MS } from './policy.js';

let inflight = 0;
let last = 0;
const now = () => Date.now();

export async function rl(label?: string) {
  while (inflight >= MAX_INFLIGHT_READS) await new Promise(r => setTimeout(r, 10));
  const dt = now() - last;
  if (dt < MIN_BATCH_DELAY_MS) await new Promise(r => setTimeout(r, MIN_BATCH_DELAY_MS - dt));
  inflight++;
}

export function done(label?: string) {
  inflight = Math.max(0, inflight - 1);
  last = now();
}

export async function mc(publicClient: any, contracts: any[]) {
  if (ENABLE_MULTICALL && publicClient?.multicall) {
    try {
      return await publicClient.multicall({ contracts, allowFailure: true });
    } catch (e) {
      // If multicall fails, fall through to sequential reads
    }
  }
  // fallback: sequential reads
  const out = [];
  for (const c of contracts) {
    try {
      const result = await publicClient.readContract(c);
      out.push({ status: 'success', result });
    } catch (e) {
      out.push({ status: 'failure', error: e });
    }
  }
  return out;
}
