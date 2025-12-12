import { encodeFunctionData, type PublicClient, type WalletClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import type { SwapPlan, SwapQuote, SwapResult, IEvmSwapAdapter } from '../../types.js';
import ISolidlyRouter from '../../abi/ISolidlyRouter.json';
import { DEFAULT_DEADLINE_SEC, DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, MAX_QUOTE_AGE_SECONDS, ENFORCE_NONZERO_MINOUT, applySlippageOut } from '../policy.js';
import { ensureApproval, trySimulate } from '../../evm/helpers.js';
import { classifyPool } from '../../classifier/index.js';
import { rl, done } from '../io.js';
import { validateUniV2Factory } from '../factoryGuard.js';
import type { Address } from '../types.js';

interface Clients {
  publicClient: PublicClient;
  walletClient?: WalletClient;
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

      // Universal non-zero minOut enforcement
      if (p.amountOutMinimum <= 0n) {
        throw new Error('minOut_zero_forbidden');
      }

      return { to: router, data, value: 0n };
    }
  };
}

// New unified adapter interface implementation
export function makeSolidlyEvmAdapter(clients: { publicClient: PublicClient; walletClient: WalletClient }, profile: RouterProfile, rpc: string): IEvmSwapAdapter {
  const { publicClient, walletClient } = clients;
  const dexAdapter = makeSolidlyAdapter(clients, profile);
  const { router } = profile;

  return {
    async classify(pool: `0x${string}`) {
      try {
        const traits = await classifyPool(pool, { rpc, preferCache: true });
        return { ok: true, traits };
      } catch (e) {
        return { ok: false };
      }
    },

    async planAndQuote(plan: SwapPlan) {
      const profileKey = plan.familyKey;
      const quoteStartTime = Date.now();

      // Factory validation (Solidly uses V2-style factory) - skip if plan.skipFactoryValidation is true
      if (profile.factory && plan.pool && !plan.skipFactoryValidation) {
        await rl();
        let token0: Address | undefined, token1: Address | undefined;
        try {
          // Solidly pools have token0/token1 - try to read from pair contract
          const ISolidlyPair = await import('../../abi/ISolidlyPair.json').then(m => m.default);
          [token0, token1] = await Promise.all([
            publicClient.readContract({ address: plan.pool, abi: ISolidlyPair as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: plan.pool, abi: ISolidlyPair as any, functionName: 'token1', args: [] })
          ]) as [Address, Address];
          done();
        } catch (e) {
          done();
          // If Solidly pair read fails, skip factory validation
        }

        if (token0 && token1) {
          await validateUniV2Factory(publicClient, profile.factory, plan.pool, token0, token1);
        }
      }

      // For Solidly, we need stable flag from classification or plan
      // Try to get it from pool classification if available
      let stable: boolean | undefined = (plan as any).stable;
      if (stable === undefined && plan.pool) {
        try {
          const traits = await classifyPool(plan.pool, { rpc, preferCache: true });
          stable = traits.stable;
        } catch {
          // If classification fails, we'll require it to be provided
        }
      }

      if (stable === undefined) {
        throw new Error('Stable flag is required for Solidly quotes');
      }

      // Clamp slippage
      const slippageBps = Math.min(plan.slippageBps ?? DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS);

      // Quote
      const quoteResult = await dexAdapter.quote({
        tokenIn: plan.tokenIn,
        tokenOut: plan.tokenOut,
        amountIn: plan.amount,
        stable
      });

      // Check quote freshness
      const quoteAge = (Date.now() - quoteStartTime) / 1000;
      if (quoteAge > MAX_QUOTE_AGE_SECONDS) {
        throw new Error(`quote_stale: quote age ${quoteAge.toFixed(2)}s exceeds MAX_QUOTE_AGE_SECONDS ${MAX_QUOTE_AGE_SECONDS}`);
      }

      // Compute minOut
      const minOut = applySlippageOut(quoteResult.amountOut, slippageBps);

      if (ENFORCE_NONZERO_MINOUT && minOut === 0n) {
        throw new Error('minOut_zero');
      }

      // Encode transaction
      const deadline = BigInt(Math.floor(Date.now() / 1000) + (plan.deadlineSec ?? DEFAULT_DEADLINE_SEC));
      const encoded = await dexAdapter.encodeSwap({
        tokenIn: plan.tokenIn,
        tokenOut: plan.tokenOut,
        amountIn: plan.amount,
        amountOutMinimum: minOut,
        recipient: plan.recipient,
        deadline,
        stable
      });

      const quote: SwapQuote = {
        amountIn: plan.amount,
        amountOut: quoteResult.amountOut,
        minOut,
        method: 'getAmountsOut',
        aux: { ...quoteResult.aux, quoteAge }
      };

      // Telemetry
      const telemetry = {
        profileKey,
        family: profile.family,
        factory: profile.factory,
        router: profile.router,
        pool: plan.pool,
        quoteMethod: 'getAmountsOut',
        minOutSource: 'quoter',
        feeOrTick: null,
        deadline: Number(deadline),
        slippageBpsApplied: slippageBps,
        minOut: minOut.toString(),
        amountOutQuoted: quoteResult.amountOut.toString()
      };
      console.log('[TELEMETRY] planAndQuote:', JSON.stringify(telemetry, null, 2));

      return {
        quote,
        tx: { to: encoded.to, data: encoded.data, value: encoded.value },
        execMeta: { stable, telemetry }
      };
    },

    async execute(planned: { quote: SwapQuote; tx: { to: `0x${string}`; data: `0x${string}`; value?: bigint }; plan: SwapPlan; execMeta?: Record<string, unknown> }) {
      const { quote, tx, plan } = planned;
      const profileKey = plan.familyKey;

      // Router guard
      if (tx.to.toLowerCase() !== profile.router.toLowerCase()) {
        throw new Error(`router_mismatch: tx.to ${tx.to} != router ${profile.router} for profile ${profileKey}`);
      }

      if (!walletClient.account) {
        throw new Error('WalletClient has no account');
      }

      // Pre-execute telemetry
      const preTelemetry = {
        profileKey,
        family: profile.family,
        factory: profile.factory,
        router: profile.router,
        pool: plan.pool,
        quoteMethod: quote.method,
        minOutSource: (planned.execMeta?.telemetry as any)?.minOutSource || 'quoter',
        feeOrTick: null,
        deadline: Number(BigInt(Math.floor(Date.now() / 1000) + (plan.deadlineSec ?? DEFAULT_DEADLINE_SEC))),
        slippageBpsApplied: (planned.execMeta?.telemetry as any)?.slippageBpsApplied || 100,
        minOut: quote.minOut.toString(),
        amountOutQuoted: quote.amountOut.toString(),
        skipApprovalCheck: !!plan.skipApprovalCheck,
        skipSimulation: !!plan.skipSimulation
      };
      console.log('[TELEMETRY] execute (pre):', JSON.stringify(preTelemetry, null, 2));

      // Ensure approval (skip if plan.skipApprovalCheck is true)
      if (!plan.skipApprovalCheck) {
      await ensureApproval({
        publicClient,
        walletClient,
        token: plan.tokenIn,
        owner: plan.recipient,
        spender: tx.to,
        amount: plan.amount
      });
      }

      // Optional simulation (skip if plan.skipSimulation is true)
      if (!plan.skipSimulation) {
      await trySimulate({
        publicClient,
        to: tx.to,
        data: tx.data,
        account: plan.recipient,
        value: tx.value
      });
      }

      // Execute - use prefetched nonce/gas if available
      const txParams: any = {
        to: tx.to,
        data: tx.data,
        value: tx.value ?? 0n,
        account: walletClient.account,
        chain: walletClient.chain
      };
      
      if (plan.prefetchedNonce !== undefined) {
        txParams.nonce = plan.prefetchedNonce;
      }
      if (plan.prefetchedGasPrice !== undefined) {
        txParams.maxFeePerGas = plan.prefetchedGasPrice;
        txParams.maxPriorityFeePerGas = plan.prefetchedPriorityFee ?? 1_000_000_000n;
      }
      
      const hash = await walletClient.sendTransaction(txParams);

      // Post-execute telemetry
      const postTelemetry = { ...preTelemetry, txHash: hash };
      console.log('[TELEMETRY] execute (post):', JSON.stringify(postTelemetry, null, 2));

      return {
        txHash: hash as `0x${string}`,
        to: tx.to,
        calldata: tx.data
      };
    }
  };
}
