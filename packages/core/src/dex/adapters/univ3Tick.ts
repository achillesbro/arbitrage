import { encodeFunctionData, type PublicClient, type WalletClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap, Address } from '../types.js';
import type { SwapPlan, SwapQuote, SwapResult, IEvmSwapAdapter } from '../../types.js';
import IHybraCLPool from '../../abi/IHybraCLPool.json';
import IHybraCLPoolV4 from '../../abi/IHybraCLPoolV4.json';
import IHybraQuoterV4 from '../../abi/IHybraQuoterV4.json';
import IHybraSwapRouterV4 from '../../abi/IHybraSwapRouterV4.json';
import { getTickSpacing } from '../tickSpacing.js';
import { SPOT_MINOUT_HAIRCUT_BPS, MINOUT_REQUIRE_NONZERO, ENABLE_V4_SPOT_FALLBACK, DEFAULT_DEADLINE_SEC, DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, MAX_QUOTE_AGE_SECONDS, ENFORCE_NONZERO_MINOUT, applySlippageOut } from '../policy.js';
import { ensureApproval, trySimulate } from '../../evm/helpers.js';
import { classifyPool } from '../../classifier/index.js';
import { mc, rl, done } from '../io.js';
import { validateUniV3TickFactory } from '../factoryGuard.js';

interface Clients {
  publicClient: PublicClient;
  walletClient?: WalletClient;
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

      // Universal non-zero minOut enforcement
      if (amountOutMinimum <= 0n) {
        throw new Error('minOut_zero_forbidden');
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

// New unified adapter interface implementation
export function makeUniV3TickEvmAdapter(clients: { publicClient: PublicClient; walletClient: WalletClient }, cfg: { router?: string; quoter?: string; execEnabled?: boolean; factory?: string }, rpc: string): IEvmSwapAdapter {
  const { publicClient, walletClient } = clients;
  const dexAdapter = makeUniV3TickSpacingAdapter(clients, cfg);
  const router = cfg.router as Address | undefined;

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
      if (!plan.pool) {
        throw new Error('poolAddress required for tick-spacing quotes');
      }

      const profileKey = plan.familyKey;
      const quoteStartTime = Date.now();

      // Discover tickSpacing if not provided
      let tickSpacing = plan.tickSpacing;
      if (tickSpacing === undefined) {
        await rl('tickSpacing.discover');
        try {
          tickSpacing = await getTickSpacing(publicClient, plan.pool, cfg.factory as Address | undefined, undefined, undefined);
          done();
        } catch (e) {
          done();
          throw e;
        }
      }

      if (tickSpacing === undefined) {
        throw new Error('Cannot determine tickSpacing for pool');
      }

      // Factory validation (skip if plan.skipFactoryValidation is true)
      if (cfg.factory && !plan.skipFactoryValidation) {
        await rl();
        let token0: Address, token1: Address;
        try {
          [token0, token1] = await Promise.all([
            publicClient.readContract({ address: plan.pool, abi: IHybraCLPool as any, functionName: 'token0', args: [] }).catch(() =>
              publicClient.readContract({ address: plan.pool, abi: IHybraCLPoolV4 as any, functionName: 'token0', args: [] })
            ),
            publicClient.readContract({ address: plan.pool, abi: IHybraCLPool as any, functionName: 'token1', args: [] }).catch(() =>
              publicClient.readContract({ address: plan.pool, abi: IHybraCLPoolV4 as any, functionName: 'token1', args: [] })
            )
          ]) as [Address, Address];
          done();
        } catch (e) {
          done();
          throw e;
        }

        await validateUniV3TickFactory(publicClient, cfg.factory as Address, plan.pool, token0, token1, tickSpacing);
      }

      // Clamp slippage
      const slippageBps = Math.min(plan.slippageBps ?? DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS);

      // Quote
      const quoteResult = await dexAdapter.quote({
        tokenIn: plan.tokenIn,
        tokenOut: plan.tokenOut,
        amountIn: plan.amount,
        tickSpacing,
        poolAddress: plan.pool
      });

      // Check quote freshness
      const quoteAge = (Date.now() - quoteStartTime) / 1000;
      if (quoteAge > MAX_QUOTE_AGE_SECONDS) {
        throw new Error(`quote_stale: quote age ${quoteAge.toFixed(2)}s exceeds MAX_QUOTE_AGE_SECONDS ${MAX_QUOTE_AGE_SECONDS}`);
      }

      // Compute minOut
      let minOut: bigint;
      let minOutSource: string;
      if (quoteResult.aux?.minOutSpot) {
        const minOutSpotValue = quoteResult.aux.minOutSpot;
        minOut = typeof minOutSpotValue === 'bigint' ? minOutSpotValue : BigInt(String(minOutSpotValue));
        minOutSource = 'spot';
      } else {
        minOut = applySlippageOut(quoteResult.amountOut, slippageBps);
        minOutSource = 'quoter';
      }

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
        tickSpacing,
        poolAddress: plan.pool,
        sqrtPriceLimitX96: 0n,
        quote: quoteResult
      } as EncodeParamsSingle);

      const method = quoteResult.aux?.method || 'quoter_v4';
      const quoteMethod = method === 'quoter_v4' ? 'qv4' : method === 'spot_v4' ? 'spot' : 'unknown';
      const quote: SwapQuote = {
        amountIn: plan.amount,
        amountOut: quoteResult.amountOut,
        minOut,
        method: quoteMethod,
        aux: { ...quoteResult.aux, quoteAge }
      };

      // Telemetry
      const telemetry = {
        profileKey,
        family: 'univ3',
        factory: cfg.factory,
        router: router,
        pool: plan.pool,
        quoteMethod,
        minOutSource,
        feeOrTick: tickSpacing,
        deadline: Number(deadline),
        slippageBpsApplied: slippageBps,
        minOut: minOut.toString(),
        amountOutQuoted: quoteResult.amountOut.toString()
      };
      console.log('[TELEMETRY] planAndQuote:', JSON.stringify(telemetry, null, 2));

      return {
        quote,
        tx: { to: encoded.to, data: encoded.data, value: encoded.value },
        execMeta: { tickSpacing, telemetry }
      };
    },

    async execute(planned: { quote: SwapQuote; tx: { to: `0x${string}`; data: `0x${string}`; value?: bigint }; plan: SwapPlan; execMeta?: Record<string, unknown> }) {
      const { quote, tx, plan } = planned;
      const profileKey = plan.familyKey;

      // Router guard
      if (!router || tx.to.toLowerCase() !== router.toLowerCase()) {
        throw new Error(`router_mismatch: tx.to ${tx.to} != router ${router} for profile ${profileKey}`);
      }

      if (!walletClient.account) {
        throw new Error('WalletClient has no account');
      }

      // Pre-execute telemetry
      const preTelemetry = {
        profileKey,
        family: 'univ3',
        factory: cfg.factory,
        router: router,
        pool: plan.pool,
        quoteMethod: quote.method,
        minOutSource: (planned.execMeta?.telemetry as any)?.minOutSource || 'unknown',
        feeOrTick: (planned.execMeta as any)?.tickSpacing || 0,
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
