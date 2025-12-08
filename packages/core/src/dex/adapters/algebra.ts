import { encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap, Address } from '../types.js';
import IAlgebraRouter from '../../abi/IAlgebraRouter.json';
import { readPoolState, algebraSpotOut } from '../algebraSpot.js';
import { EXECUTION_ALLOWED_FAMILIES } from '../policy.js';

interface Clients {
  publicClient: PublicClient;
}

interface AlgebraConfig {
  router: Address;
  quoter?: Address;
  factory?: Address;
  quoterLegacy?: Address;
}

// Algebra adapter: quote-only via on-chain spot quotes
// Execution is disabled (quote-only mode)

export function makeAlgebraAdapter(clients: Clients, cfg: AlgebraConfig): DexAdapter {
  const { publicClient } = clients;

  return {
    family: 'algebra',
    supports: (p) => !!(p.tokenIn && p.tokenOut && typeof p.amountIn === 'bigint'),
    async quote(p: QuoteParamsSingle): Promise<QuoteResult> {
      // p must include: poolAddress, tokenIn, tokenOut, amountIn
      if (!p.poolAddress) {
        throw new Error('Algebra quote requires pool address');
      }

      const s = await readPoolState({ publicClient }, p.poolAddress);

      const zeroForOne =
        p.tokenIn.toLowerCase() === s.token0.toLowerCase() &&
        p.tokenOut.toLowerCase() === s.token1.toLowerCase();

      const oneForZero =
        p.tokenIn.toLowerCase() === s.token1.toLowerCase() &&
        p.tokenOut.toLowerCase() === s.token0.toLowerCase();

      if (!zeroForOne && !oneForZero) {
        throw new Error('tokenIn/tokenOut not in pool token set');
      }

      const amountOut = algebraSpotOut(p.amountIn, s.sqrtPriceX96, zeroForOne);

      return {
        amountOut,
        aux: { method: 'onchain_spot', token0: s.token0, token1: s.token1 }
      };
    },
    async encodeSwap(p: EncodeParamsSingle): Promise<EncodedSwap> {
      // Guard execution - Algebra is quote-only
      if (!EXECUTION_ALLOWED_FAMILIES.has('algebra')) {
        throw new Error('Execution disabled for Algebra (quote-only mode)');
      }

      // If execution is enabled in the future, resolve deployer and encode
      let deployer: Address;
      try {
        deployer = await publicClient.readContract({
          address: cfg.router,
          abi: IAlgebraRouter as any,
          functionName: 'poolDeployer',
          args: []
        }) as Address;
      } catch (e) {
        throw new Error(`Failed to resolve deployer from router ${cfg.router}: ${e instanceof Error ? e.message : String(e)}`);
      }

      const data = encodeFunctionData({
        abi: IAlgebraRouter,
        functionName: 'exactInputSingle',
        args: [{
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          deployer,
          recipient: p.recipient,
          deadline: p.deadline,
          amountIn: p.amountIn,
          amountOutMinimum: p.amountOutMinimum,
          limitSqrtPrice: p.sqrtPriceLimitX96 ?? 0n
        }]
      });

      return { to: cfg.router, data, value: 0n };
    }
  };
}
