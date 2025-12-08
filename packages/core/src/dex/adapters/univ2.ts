import { encodeFunctionData, type PublicClient, type Address } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import IUniswapV2Router02 from '../../abi/IUniswapV2Router02.json';

interface Clients {
  publicClient: PublicClient;
}

// Multicall ABI for wrapping swaps
const MULTICALL_ABI = [
  {
    type: 'function',
    name: 'multicall',
    inputs: [
      { name: 'deadline', type: 'uint256' },
      { name: 'data', type: 'bytes[]' }
    ],
    outputs: [{ name: 'results', type: 'bytes[]' }],
    stateMutability: 'payable'
  }
] as const;

export function makeUniV2Adapter(clients: Clients, profile: RouterProfile): DexAdapter {
  const { publicClient } = clients;
  const { router } = profile;
  const executionRouter = ((profile.meta?.executionRouter as string | undefined) || router) as Address;
  const useMulticall = profile.meta?.wrapInMulticall === true;

  return {
    family: 'univ2',
    supports: (p) => !!p.tokenIn && !!p.tokenOut && typeof p.amountIn === 'bigint',
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      // Use the original router for quoting (has getAmountsOut)
      const amounts = await publicClient.readContract({
        address: router,
        abi: IUniswapV2Router02,
        functionName: 'getAmountsOut',
        args: [p.amountIn, [p.tokenIn, p.tokenOut]]
      }) as bigint[];

      return { amountOut: amounts[amounts.length - 1] };
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      // If multicall is enabled, use a different function signature (no deadline in swap)
      if (useMulticall) {
        // For multicall, the swap function signature is: swapExactTokensForTokens(uint256,uint256,address[],address)
        // The deadline is passed to the multicall wrapper, not the swap function
        const swapAbiWithoutDeadline = [
          {
            type: 'function',
            name: 'swapExactTokensForTokens',
            inputs: [
              { name: 'amountIn', type: 'uint256' },
              { name: 'amountOutMin', type: 'uint256' },
              { name: 'path', type: 'address[]' },
              { name: 'to', type: 'address' }
            ],
            outputs: [{ name: 'amounts', type: 'uint256[]' }],
            stateMutability: 'nonpayable'
          }
        ] as const;

        const swapData = encodeFunctionData({
          abi: swapAbiWithoutDeadline,
          functionName: 'swapExactTokensForTokens',
          args: [
            p.amountIn,
            p.amountOutMinimum,
            [p.tokenIn, p.tokenOut],
            p.recipient
          ]
        });

        const multicallData = encodeFunctionData({
          abi: MULTICALL_ABI,
          functionName: 'multicall',
          args: [p.deadline, [swapData]]
        });
        return { to: executionRouter, data: multicallData, value: 0n };
      }

      // Standard Router02 encoding (with deadline)
      const swapData = encodeFunctionData({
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

      return { to: router, data: swapData, value: 0n };
    }
  };
}
