import { encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import IAlgebraQuoter from '../../abi/IAlgebraQuoter.json' assert { type: 'json' };
import IAlgebraRouter from '../../abi/IAlgebraRouter.json' assert { type: 'json' };

interface Clients {
  publicClient: PublicClient;
}

export function makeAlgebraAdapter(clients: Clients, profile: RouterProfile): DexAdapter {
  const { publicClient } = clients;
  const { router, quoterV2 } = profile;

  return {
    family: 'algebra',
    supports: (p) => !!p.tokenIn && !!p.tokenOut && typeof p.amountIn === 'bigint',
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      if (!quoterV2) {
        throw new Error(`Algebra quoter not configured for profile ${profile.key}`);
      }

      const result = await publicClient.readContract({
        address: quoterV2,
        abi: IAlgebraQuoter,
        functionName: 'quoteExactInputSingle',
        args: [{
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          amountIn: p.amountIn,
          sqrtPriceLimitX96: p.sqrtPriceLimitX96 ?? 0n
        }]
      }) as [bigint, bigint, number, bigint];

      return {
        amountOut: result[0],
        aux: {
          sqrtPriceX96After: result[1],
          initializedTicksCrossed: result[2],
          gasEstimate: result[3]
        }
      };
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      const data = encodeFunctionData({
        abi: IAlgebraRouter,
        functionName: 'exactInputSingle',
        args: [{
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          recipient: p.recipient,
          deadline: p.deadline,
          amountIn: p.amountIn,
          amountOutMinimum: p.amountOutMinimum,
          sqrtPriceLimitX96: p.sqrtPriceLimitX96 ?? 0n,
        }]
      });

      return { to: router, data, value: 0n };
    }
  };
}
