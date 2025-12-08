import { encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import IUniswapV2Router02 from '../../abi/IUniswapV2Router02.json' assert { type: 'json' };

interface Clients {
  publicClient: PublicClient;
}

export function makeUniV2Adapter(clients: Clients, profile: RouterProfile): DexAdapter {
  const { publicClient } = clients;
  const { router } = profile;

  return {
    family: 'univ2',
    supports: (p) => !!p.tokenIn && !!p.tokenOut && typeof p.amountIn === 'bigint',
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      const amounts = await publicClient.readContract({
        address: router,
        abi: IUniswapV2Router02,
        functionName: 'getAmountsOut',
        args: [p.amountIn, [p.tokenIn, p.tokenOut]]
      }) as bigint[];

      return { amountOut: amounts[amounts.length - 1] };
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      const data = encodeFunctionData({
        abi: IUniswapV2Router02,
        functionName: 'swapExactTokensForTokens',
        args: [
          p.amountIn,
          p.amountOutMinimum,
          [p.tokenIn, p.tokenOut],
          p.recipient,
          p.deadline
        ]
      });

      return { to: router, data, value: 0n };
    }
  };
}
