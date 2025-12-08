import { encodeAbiParameters, encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import IUniswapV3QuoterV2 from '../../abi/IUniswapV3QuoterV2.json' assert { type: 'json' };
import IUniswapV3Quoter from '../../abi/IUniswapV3Quoter.json' assert { type: 'json' };
import IUniswapV3SwapRouter from '../../abi/IUniswapV3SwapRouter.json' assert { type: 'json' };

interface Clients {
  publicClient: PublicClient;
}

export function makeUniV3Adapter(clients: Clients, profile: RouterProfile): DexAdapter {
  const { publicClient } = clients;
  const { router, quoterV2, quoterV1, v3RouterVariant, v3QuoterOrder } = profile;

  return {
    family: 'univ3',
    supports: (p) => !!p.tokenIn && !!p.tokenOut && typeof p.amountIn === 'bigint',
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      if (!p.fee) {
        throw new Error('Fee is required for Uni-V3 quotes');
      }

      for (const variant of v3QuoterOrder ?? ['v2', 'v1']) {
        try {
          if (variant === 'v2' && quoterV2) {
            const result = await publicClient.readContract({
              address: quoterV2,
              abi: IUniswapV3QuoterV2,
              functionName: 'quoteExactInputSingle',
              args: [{
                tokenIn: p.tokenIn,
                tokenOut: p.tokenOut,
                fee: p.fee,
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
          }

          if (variant === 'v1' && quoterV1) {
            const amountOut = await publicClient.readContract({
              address: quoterV1,
              abi: IUniswapV3Quoter,
              functionName: 'quoteExactInputSingle',
              args: [
                p.tokenIn,
                p.tokenOut,
                p.fee,
                p.amountIn,
                p.sqrtPriceLimitX96 ?? 0n
              ]
            }) as bigint;

            return { amountOut };
          }
        } catch {
          // Continue to next quoter variant
        }
      }

      throw new Error(`No working V3 quoter available for profile ${profile.key}`);
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      if (!p.fee) {
        throw new Error('Fee is required for Uni-V3 swaps');
      }

      if (v3RouterVariant === 'router01_flat') {
        const encodedParams = encodeAbiParameters(
          [
            { type: 'address' },
            { type: 'address' },
            { type: 'uint24' },
            { type: 'address' },
            { type: 'uint256' },
            { type: 'uint256' },
            { type: 'uint256' },
            { type: 'uint160' },
          ],
          [
            p.tokenIn,
            p.tokenOut,
            p.fee,
            p.recipient,
            p.deadline,
            p.amountIn,
            p.amountOutMinimum,
            p.sqrtPriceLimitX96 ?? 0n,
          ]
        );

        return {
          to: router,
          data: `0x414bf389${encodedParams.slice(2)}` as `0x${string}`,
          value: 0n
        };
      }

      if (v3RouterVariant === 'swaprouter_tuple') {
        const data = encodeFunctionData({
          abi: IUniswapV3SwapRouter,
          functionName: 'exactInputSingle',
          args: [{
            tokenIn: p.tokenIn,
            tokenOut: p.tokenOut,
            fee: p.fee,
            recipient: p.recipient,
            deadline: p.deadline,
            amountIn: p.amountIn,
            amountOutMinimum: p.amountOutMinimum,
            sqrtPriceLimitX96: p.sqrtPriceLimitX96 ?? 0n,
          }]
        });

        return { to: router, data, value: 0n };
      }

      throw new Error(`Unknown V3 router variant for ${profile.key}`);
    }
  };
}
