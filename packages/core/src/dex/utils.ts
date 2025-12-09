import type { PublicClient, WalletClient } from 'viem';
import type { RouterProfile, DexAdapter } from './types.js';
import { makeUniV3Adapter } from './adapters/univ3.js';
import { makeUniV3TickSpacingAdapter } from './adapters/univ3Tick.js';
import { makeUniV2Adapter } from './adapters/univ2.js';
import { makeSolidlyAdapter } from './adapters/solidly.js';
import { makeAlgebraAdapter } from './adapters/algebra.js';
import { makeUniversalRouterAdapter } from './adapters/universalRouter.js';

interface Clients {
  publicClient: PublicClient;
  walletClient?: WalletClient;
}

export function adapterFromProfile(profile: RouterProfile, clients: Clients): DexAdapter {
  switch (profile.family) {
    case 'univ3': {
      const variant = profile.meta?.variant as 'feeTiered' | 'tickSpacing' | undefined;
      // UltraSolid V3: fee-tiered with SwapRouter
      if (typeof profile.meta?.label === 'string' && profile.meta.label.includes('UltraSolid') && variant === 'feeTiered') {
        return makeUniV3Adapter(clients, profile);
      }
      if (variant === 'feeTiered') {
        return makeUniV3Adapter(clients, profile);
      }
      if (variant === 'tickSpacing') {
        return makeUniV3TickSpacingAdapter(clients, {
          router: profile.router,
          quoter: profile.quoterV2,
          factory: profile.factory,
          execEnabled: !!profile.meta?.execEnabled
        });
      }
      // Default to standard UniV3 adapter if no variant specified
      return makeUniV3Adapter(clients, profile);
    }
    case 'univ2': {
      // UltraSolid V2: direct Router02 (no multicall wrapper)
      if (typeof profile.meta?.label === 'string' && profile.meta.label.includes('UltraSolid')) {
        return makeUniV2Adapter(clients, profile);
      }
      return makeUniV2Adapter(clients, profile);
    }
    case 'univ2_solidly':
      return makeSolidlyAdapter(clients, profile);
    case 'algebra': {
      const quoterPreferred = (profile.quoterV2 as `0x${string}` | undefined) ||
        (profile.meta?.quoterPreferred as `0x${string}` | undefined);
      const quoterLegacy = profile.meta?.quoterLegacy as `0x${string}` | undefined;
      return makeAlgebraAdapter(clients, {
        router: profile.router,
        quoter: quoterPreferred,
        factory: profile.factory,
        quoterLegacy,
        profile
      });
    }
    default:
      throw new Error(`Unknown family: ${profile.family}`);
  }
}

export function getExecutionAdapter(clients: Clients, profile: RouterProfile) {
  // Prefer UR when enabled
  if (profile.family === 'univ3' && profile.meta?.urEnabled && profile.meta?.universalRouter) {
    return makeUniversalRouterAdapter(clients, { 
      urAddress: profile.meta.universalRouter as `0x${string}` 
    });
  }
  // Fallback to family routers (handled by adapterFromProfile)
  return null;
}
