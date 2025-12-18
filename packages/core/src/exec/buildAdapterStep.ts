import type { PublicClient } from 'viem';
import type { Address, EncodedSwap, RouterProfile } from '../dex/types.js';
import { getProfileByKey } from '../dex/registry.js';
import { adapterFromProfile } from '../dex/utils.js';

export type EncodedCall = {
  to: `0x${string}`;
  data: `0x${string}`;
  value: bigint;
};

export async function buildSwapCallFromProfile(args: {
  profileKey: string;
  pool: `0x${string}`;
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  amountIn: bigint;
  minOut: bigint;
  recipient: `0x${string}`;
  deadline: bigint;
  publicClient: PublicClient;
  fee?: number;
  tickSpacing?: number;
  stable?: boolean;
}): Promise<EncodedCall> {
  const profile: RouterProfile = getProfileByKey(args.profileKey);
  const adapter = adapterFromProfile(profile, { publicClient: args.publicClient });

  const enc: EncodedSwap = await adapter.encodeSwap({
    tokenIn: args.tokenIn as Address,
    tokenOut: args.tokenOut as Address,
    amountIn: args.amountIn,
    amountOutMinimum: args.minOut,
    recipient: args.recipient as Address,
    deadline: args.deadline,
    fee: args.fee,
    tickSpacing: args.tickSpacing,
    stable: args.stable,
    poolAddress: args.pool as Address,
  });

  return {
    to: enc.to,
    data: enc.data,
    value: enc.value ?? 0n,
  };
}


