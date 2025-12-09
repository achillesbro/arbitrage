import { encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap, Address } from '../types.js';
import IHybraCLPool from '../../abi/IHybraCLPool.json';
import IHybraCLPoolV4 from '../../abi/IHybraCLPoolV4.json';
import IHybraQuoterV4 from '../../abi/IHybraQuoterV4.json';
import IHybraSwapRouterV4 from '../../abi/IHybraSwapRouterV4.json';
import { getTickSpacing } from '../tickSpacing.js';
import { SPOT_MINOUT_HAIRCUT_BPS, MINOUT_REQUIRE_NONZERO, ENABLE_V4_SPOT_FALLBACK } from '../policy.js';
import { mc } from '../io.js';

interface Clients {
  publicClient: PublicClient;
}

function requireMinOut(x: bigint) {
  if (MINOUT_REQUIRE_NONZERO && x === 0n) {
    throw new Error('minOut must be > 0');
  }
}

// UniV3 Tick-Spacing adapter: uses quoter for quotes and swapRouter for execution

export function makeUniV3TickSpacingAdapter(clients: Clients, cfg: { router?: string; quoter?: string; execEnabled?: boolean; factory?: string }): DexAdapter {
  const { publicClient } = clients;
  const router = cfg.router as Address | undefined;
  const quoter = cfg.quoter as Address | undefined;
  const factory = cfg.factory as Address | undefined;

  return {
    family: 'univ3',
    supports: (p) => !!(p.tokenIn && p.tokenOut && typeof p.amountIn === 'bigint'),
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      if (!quoter) {
        throw new Error('Quoter address required for Hybra V4 tick-spacing quotes');
      }

      if (!p.poolAddress) {
        throw new Error('poolAddress required for Hybra V4 tick-spacing quotes');
      }

      // Discover tickSpacing using getTickSpacing (handles direct read + factory search)
      let tickSpacing: number | undefined = p.tickSpacing;
      if (tickSpacing === undefined) {
        // Get token0/token1 for factory search
        // Try Hybra-specific ABI first, then fall back to V4 ABI
        let token0: Address | undefined;
        let token1: Address | undefined;
        try {
          const [t0, t1] = await Promise.all([
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'token1', args: [] })
          ]);
          token0 = t0 as Address;
          token1 = t1 as Address;
        } catch {
          // Fall back to V4 ABI
          try {
            const [t0, t1] = await Promise.all([
              publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'token0', args: [] }),
              publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'token1', args: [] })
            ]);
            token0 = t0 as Address;
            token1 = t1 as Address;
          } catch {
            // tokens undefined, will try direct read only
          }
        }

        tickSpacing = await getTickSpacing(publicClient as any, p.poolAddress, factory, token0, token1);
      }

      if (tickSpacing === undefined) {
        throw new Error('Cannot determine tickSpacing for pool - try providing it manually');
      }

      try {
        const result = await publicClient.readContract({
          address: quoter,
          abi: IHybraQuoterV4,
          functionName: 'quoteExactInputSingle',
          args: [{
            tokenIn: p.tokenIn,
            tokenOut: p.tokenOut,
            amountIn: p.amountIn,
            tickSpacing: tickSpacing,
            sqrtPriceLimitX96: p.sqrtPriceLimitX96 ?? 0n
          }]
        }) as [bigint, bigint, number, bigint];

        return {
          amountOut: result[0],
          aux: {
            sqrtPriceX96After: result[1],
            initializedTicksCrossed: result[2],
            gasEstimate: result[3],
            method: 'quoter_v4'
          }
        };
      } catch (error) {
        // Fallback to spot quote if quoter fails
        if (!p.poolAddress) {
          throw new Error(`Quoter failed and poolAddress not provided: ${error instanceof Error ? error.message : String(error)}`);
        }

        if (!ENABLE_V4_SPOT_FALLBACK) {
          throw error;
        }

        // Use sequential reads to avoid multicall issues
        // Try Hybra-specific 6-field slot0 first, then fall back to generic 7-field
        let slot0: any;
        let token0Addr: string;
        let token1Addr: string;
        try {
          [slot0, token0Addr, token1Addr] = await Promise.all([
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'slot0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'token1', args: [] })
          ]) as [any, string, string];
        } catch {
          // Fall back to V4 ABI (7-field slot0)
          [slot0, token0Addr, token1Addr] = await Promise.all([
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'slot0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'token1', args: [] })
          ]) as [any, string, string];
        }

        const slot0Data = slot0 as any;
        token0Addr = token0Addr as string;
        token1Addr = token1Addr as string;

        const sqrt = slot0Data[0] as bigint;
        const zeroForOne = p.tokenIn.toLowerCase() === token0Addr.toLowerCase();

        const Q96 = 2n ** 96n;
        const priceX128 = sqrt * sqrt;
        let amountOut = zeroForOne 
          ? (p.amountIn * priceX128) / (Q96 * Q96) 
          : (p.amountIn * (Q96 * Q96)) / priceX128;

        const minOutSpot = (amountOut * BigInt(10_000 - SPOT_MINOUT_HAIRCUT_BPS)) / 10_000n;

        return { 
          amountOut, 
          aux: { 
            method: 'spot_v4', 
            minOutSpot,
            tickSpacing 
          } 
        };
      }
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      if (!router) {
        throw new Error('Router address required for Hybra V4 tick-spacing swaps');
      }

      if (!cfg.execEnabled) {
        throw new Error('Execution disabled for Hybra V4 (tick-spacing)');
      }

      // Resolve tickSpacing using discovery
      if (!p.poolAddress) {
        throw new Error('poolAddress required for Hybra V4 tick-spacing swaps');
      }

      let tickSpacing: number | undefined = p.tickSpacing;
      if (tickSpacing === undefined) {
        // Get token0/token1 for factory search
        // Try Hybra-specific ABI first, then fall back to V4 ABI
        let token0: Address | undefined;
        let token1: Address | undefined;
        try {
          const [t0, t1] = await Promise.all([
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPool as any, functionName: 'token1', args: [] })
          ]);
          token0 = t0 as Address;
          token1 = t1 as Address;
        } catch {
          // Fall back to V4 ABI
          try {
            const [t0, t1] = await Promise.all([
              publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'token0', args: [] }),
              publicClient.readContract({ address: p.poolAddress, abi: IHybraCLPoolV4 as any, functionName: 'token1', args: [] })
            ]);
            token0 = t0 as Address;
            token1 = t1 as Address;
          } catch {
            // tokens undefined, will skip factory search
          }
        }

        tickSpacing = await getTickSpacing(publicClient, p.poolAddress, factory, token0, token1);
      }

      if (tickSpacing === undefined) {
        throw new Error('Cannot determine tickSpacing for pool');
      }

      // Use spot-derived minOut if amountOutMinimum is 0 and we have it from quote
      let amountOutMinimum = p.amountOutMinimum;
      if (amountOutMinimum === 0n && ENABLE_V4_SPOT_FALLBACK && (p as any).quote?.aux?.minOutSpot) {
        const minOutSpotValue = (p as any).quote.aux.minOutSpot;
        amountOutMinimum = typeof minOutSpotValue === 'bigint' ? minOutSpotValue : BigInt(String(minOutSpotValue));
      }

      requireMinOut(amountOutMinimum);

      const data = encodeFunctionData({
        abi: IHybraSwapRouterV4,
        functionName: 'exactInputSingle',
        args: [{
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          tickSpacing: tickSpacing,
          recipient: p.recipient,
          deadline: p.deadline,
          amountIn: p.amountIn,
          amountOutMinimum: amountOutMinimum,
          sqrtPriceLimitX96: p.sqrtPriceLimitX96 ?? 0n,
        }]
      });

      return { to: router, data, value: 0n };
    }
  };
}
