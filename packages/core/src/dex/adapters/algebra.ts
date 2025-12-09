import { encodeFunctionData, type PublicClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap, Address } from '../types.js';
import IAlgebraRouter from '../../abi/IAlgebraRouter.json';
import { readPoolState, algebraSpotOut } from '../algebraSpot.js';

interface Clients {
  publicClient: PublicClient;
}

interface AlgebraConfig {
  router: Address;
  quoter?: Address;
  factory?: Address;
  quoterLegacy?: Address;
  profile?: RouterProfile;
}

const DEPLOYER_ZERO = '0x0000000000000000000000000000000000000000' as const;

function resolveDeployer(profile?: RouterProfile): `0x${string}` {
  return (profile?.meta?.algebraDeployer ?? DEPLOYER_ZERO) as `0x${string}`;
}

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
      if (p.amountOutMinimum === 0n) {
        throw new Error('algebra/minOut_zero_not_allowed');
      }

      const deployer = resolveDeployer(cfg.profile);

      const deadline = p.deadline ?? BigInt(Math.floor(Date.now() / 1000) + 60);

      const data = encodeFunctionData({
        abi: IAlgebraRouter,
        functionName: 'exactInputSingle',
        args: [{
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          deployer,
          recipient: p.recipient,
          deadline,
          amountIn: p.amountIn,
          amountOutMinimum: p.amountOutMinimum,
          limitSqrtPrice: p.sqrtPriceLimitX96 ?? 0n
        }]
      });

      return { to: cfg.router, data, value: 0n };
    }
  };
}
