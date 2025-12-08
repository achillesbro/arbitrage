import { encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import ISolidlyRouter from '../../abi/ISolidlyRouter.json' assert { type: 'json' };

interface Clients {
  publicClient: PublicClient;
}

export function makeSolidlyAdapter(clients: Clients, profile: RouterProfile): DexAdapter {
  const { publicClient } = clients;
  const { router } = profile;

  return {
    family: 'univ2_solidly',
    supports: (p) => !!p.tokenIn && !!p.tokenOut && typeof p.amountIn === 'bigint',
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      if (p.stable === undefined) {
        throw new Error('Stable flag is required for Solidly quotes');
      }

      const amounts = await publicClient.readContract({
        address: router,
        abi: ISolidlyRouter,
        functionName: 'getAmountsOut',
        args: [p.amountIn, [p.tokenIn, p.tokenOut], p.stable]
      }) as bigint[];

      return { amountOut: amounts[amounts.length - 1] };
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      if (p.stable === undefined) {
        throw new Error('Stable flag is required for Solidly swaps');
      }

      const data = encodeFunctionData({
        abi: ISolidlyRouter,
        functionName: 'swapExactTokensForTokens',
        args: [
          p.amountIn,
          p.amountOutMinimum,
          [p.tokenIn, p.tokenOut],
          p.recipient,
          p.deadline,
          p.stable
        ]
      });

      return { to: router, data, value: 0n };
    }
  };
}
