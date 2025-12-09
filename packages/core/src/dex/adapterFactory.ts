import type { PublicClient, WalletClient } from 'viem';
import type { RouterProfile } from './types.js';
import type { IEvmSwapAdapter } from '../types.js';
import { makeUniV2EvmAdapter } from './adapters/univ2.js';
import { makeUniV3EvmAdapter } from './adapters/univ3.js';
import { makeUniV3TickEvmAdapter } from './adapters/univ3Tick.js';
import { makeAlgebraEvmAdapter } from './adapters/algebra.js';
import { makeSolidlyEvmAdapter } from './adapters/solidly.js';

interface Clients {
  publicClient: PublicClient;
  walletClient: WalletClient;
}

export function makeEvmAdapter(clients: Clients, profile: RouterProfile, rpc: string): IEvmSwapAdapter {
  switch (profile.family) {
    case 'univ2': {
      return makeUniV2EvmAdapter(clients, profile, rpc);
    }
    case 'univ3': {
      const variant = profile.meta?.variant as 'feeTiered' | 'tickSpacing' | undefined;
      if (variant === 'tickSpacing') {
        return makeUniV3TickEvmAdapter(clients, {
          router: profile.router,
          quoter: profile.quoterV2,
          factory: profile.factory,
          execEnabled: !!profile.meta?.execEnabled
        }, rpc);
      } else {
        return makeUniV3EvmAdapter(clients, profile, rpc);
      }
    }
    case 'algebra': {
      const quoterPreferred = (profile.quoterV2 as `0x${string}` | undefined) ||
        (profile.meta?.quoterPreferred as `0x${string}` | undefined);
      const quoterLegacy = profile.meta?.quoterLegacy as `0x${string}` | undefined;
      return makeAlgebraEvmAdapter(clients, {
        router: profile.router,
        quoter: quoterPreferred,
        factory: profile.factory,
        quoterLegacy,
        profile
      }, rpc);
    }
    case 'univ2_solidly': {
      return makeSolidlyEvmAdapter(clients, profile, rpc);
    }
    default:
      throw new Error(`Unknown family ${profile.family}`);
  }
}
