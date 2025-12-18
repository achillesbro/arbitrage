import type { Address, PublicClient, WalletClient, Chain, Account } from 'viem';
import { encodeFunctionData } from 'viem';
import type { ArbCandidate, ArbStep } from '../types/arbCandidate.js';

const ARB_ABI = [
  {
    name: 'executeStepsFromHype',
    type: 'function',
    stateMutability: 'payable',
    inputs: [
      {
        name: 'steps',
        type: 'tuple[]',
        components: [
          { name: 'target', type: 'address' },
          { name: 'value', type: 'uint256' },
          { name: 'data', type: 'bytes' },
        ],
      },
      { name: 'minHypeProfit', type: 'uint256' },
      { name: 'deadline', type: 'uint256' },
    ],
    outputs: [],
  },
  {
    name: 'isRouterAllowed',
    type: 'function',
    stateMutability: 'view',
    inputs: [{ name: 'router', type: 'address' }],
    outputs: [{ type: 'bool' }],
  },
  // Useful errors for decode in simulate/write failures (when node provides revert data)
  { name: 'SwapFailed', type: 'error', inputs: [{ name: 'swapIndex', type: 'uint8' }, { name: 'returnData', type: 'bytes' }] },
  { name: 'RouterNotAllowed', type: 'error', inputs: [{ name: 'router', type: 'address' }] },
  { name: 'ExecutorNotAllowed', type: 'error', inputs: [{ name: 'executor', type: 'address' }] },
  { name: 'ContractPaused', type: 'error', inputs: [] },
  { name: 'DeadlineExpired', type: 'error', inputs: [{ name: 'deadline', type: 'uint256' }, { name: 'currentTime', type: 'uint256' }] },
  { name: 'UnprofitableTrade', type: 'error', inputs: [{ name: 'balanceBefore', type: 'uint256' }, { name: 'balanceAfter', type: 'uint256' }, { name: 'minProfit', type: 'uint256' }] },
] as const;

export type ExecuteCandidateOptions = {
  arbContract: Address;
  account: Account;
  chain: Chain;
  /** If true, do not send tx; just return encoded calldata. */
  dryRun?: boolean;
};

export type ExecuteCandidateResult =
  | { dryRun: true; to: Address; data: `0x${string}`; value: bigint }
  | { dryRun: false; txHash: `0x${string}` };

function normalizeSteps(steps: ArbStep[]): { target: Address; value: bigint; data: `0x${string}` }[] {
  return steps.map((s) => ({
    target: s.target as Address,
    value: BigInt(s.value),
    data: s.data,
  }));
}

/**
 * Execute a step-based candidate by funding from native HYPE.
 *
 * - Sends msg.value = candidate.amountHypeIn
 * - Calls SimpleArbitrage.executeStepsFromHype(steps, minHypeProfit, deadline)
 * - No allowance/approval checks in the hot path (handled separately by approve-all.ts)
 */
export async function executeCandidateFromHype(
  clients: { publicClient: PublicClient; walletClient: WalletClient },
  candidate: ArbCandidate,
  opts: ExecuteCandidateOptions
): Promise<ExecuteCandidateResult> {
  const { walletClient, publicClient } = clients;

  const arb = opts.arbContract;
  const deadline = BigInt(candidate.deadline);
  const value = BigInt(candidate.amountHypeIn);
  const minHypeProfit = BigInt(candidate.minHypeProfit);
  const steps = normalizeSteps(candidate.steps);

  // Optional pre-check: ensure all unique targets are whitelisted
  const uniqTargets = Array.from(new Set(steps.map((s) => s.target.toLowerCase())));
  const allowed = await Promise.all(
    uniqTargets.map(async (t) => {
      const ok = (await publicClient.readContract({
        address: arb,
        abi: ARB_ABI,
        functionName: 'isRouterAllowed',
        args: [t as Address],
      })) as boolean;
      return { t, ok };
    })
  );
  for (const a of allowed) {
    if (!a.ok) throw new Error(`router_not_whitelisted: ${a.t}`);
  }

  const data = encodeFunctionData({
    abi: ARB_ABI,
    functionName: 'executeStepsFromHype',
    args: [steps, minHypeProfit, deadline],
  });

  if (opts.dryRun) return { dryRun: true, to: arb, data, value };

  const txHash = await walletClient.writeContract({
    address: arb,
    abi: ARB_ABI,
    functionName: 'executeStepsFromHype',
    args: [steps, minHypeProfit, deadline],
    account: opts.account as any,
    chain: opts.chain as any,
    value,
  });

  return { dryRun: false, txHash };
}


