import { encodeAbiParameters, encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import IUniswapV3QuoterV2 from '../../abi/IUniswapV3QuoterV2.json';
import IUniswapV3Quoter from '../../abi/IUniswapV3Quoter.json';
import IUniswapV3SwapRouter from '../../abi/IUniswapV3SwapRouter.json';
import IUniswapV3Pool from '../../abi/IUniswapV3Pool.json';
import { SPOT_MINOUT_HAIRCUT_BPS, MINOUT_REQUIRE_NONZERO, ENABLE_V3_SPOT_FALLBACK } from '../policy.js';
import { mc } from '../io.js';

function requireMinOut(x: bigint) {
  if (MINOUT_REQUIRE_NONZERO && x === 0n) {
    throw new Error('minOut must be > 0');
  }
}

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
                gasEstimate: result[3],
                method: 'quoterV2'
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

            return { 
              amountOut,
              aux: { method: 'quoterV1' }
            };
          }
        } catch {
          // Continue to next quoter variant
        }
      }

      // Try router simulate as fallback
      if (router && v3RouterVariant === 'swaprouter_tuple') {
        try {
          const data = encodeFunctionData({
            abi: IUniswapV3SwapRouter,
            functionName: 'exactInputSingle',
            args: [{
              tokenIn: p.tokenIn,
              tokenOut: p.tokenOut,
              fee: p.fee,
              recipient: '0x0000000000000000000000000000000000000000',
              deadline: BigInt(Math.floor(Date.now() / 1000) + 600),
              amountIn: p.amountIn,
              amountOutMinimum: 0n,
              sqrtPriceLimitX96: p.sqrtPriceLimitX96 ?? 0n,
            }]
          });

          const result = await publicClient.call({
            to: router,
            data
          });

          if (result.data && result.data !== '0x') {
            // Decode amountOut from return data (first uint256)
            const amountOutHex = result.data.slice(2, 66);
            const amountOut = BigInt('0x' + amountOutHex);
            return {
              amountOut,
              aux: { method: 'routerSim' }
            };
          }
        } catch {
          // Continue to spot fallback
        }
      }

      // Spot fallback - use sequential reads to avoid multicall issues
      if (ENABLE_V3_SPOT_FALLBACK && p.poolAddress) {
        try {
          const [slot0, token0, token1] = await Promise.all([
            publicClient.readContract({ address: p.poolAddress, abi: IUniswapV3Pool as any, functionName: 'slot0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IUniswapV3Pool as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IUniswapV3Pool as any, functionName: 'token1', args: [] })
          ]);

          const sqrt = (slot0 as any)[0] as bigint;
          const zeroForOne = p.tokenIn.toLowerCase() === ((token0 as string).toLowerCase());

          const Q96 = 2n ** 96n;
          const priceX128 = sqrt * sqrt;
          const amountOutSpot = zeroForOne 
            ? (p.amountIn * priceX128) / (Q96 * Q96) 
            : (p.amountIn * (Q96 * Q96)) / priceX128;

          const minOutSpot = (amountOutSpot * BigInt(10_000 - SPOT_MINOUT_HAIRCUT_BPS)) / 10_000n;

          return {
            amountOut: amountOutSpot,
            aux: {
              method: 'spot_v3',
              minOutSpot
            }
          };
        } catch (spotError) {
          // If spot fallback also fails, throw original error
        }
      }

      throw new Error(`No working V3 quoter available for profile ${profile.key}`);
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      if (!p.fee) {
        throw new Error('Fee is required for Uni-V3 swaps');
      }

      // Use spot-derived minOut if amountOutMinimum is 0 and we have it from quote
      let amountOutMinimum = p.amountOutMinimum;
      if (amountOutMinimum === 0n && ENABLE_V3_SPOT_FALLBACK && (p as any).quote?.aux?.minOutSpot) {
        const minOutSpotValue = (p as any).quote.aux.minOutSpot;
        amountOutMinimum = typeof minOutSpotValue === 'bigint' ? minOutSpotValue : BigInt(String(minOutSpotValue));
      }

      requireMinOut(amountOutMinimum);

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
            amountOutMinimum,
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
