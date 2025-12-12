import { encodeFunctionData, type PublicClient, type WalletClient } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap, Address } from '../types.js';
import type { SwapPlan, SwapQuote, SwapResult, IEvmSwapAdapter } from '../../types.js';
import IAlgebraRouter from '../../abi/IAlgebraRouter.json';
import { readPoolState, algebraSpotOut } from '../algebraSpot.js';
import { DEFAULT_DEADLINE_SEC, DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, MAX_QUOTE_AGE_SECONDS, ENFORCE_NONZERO_MINOUT, applySlippageOut } from '../policy.js';
import { ensureApproval, trySimulate } from '../../evm/helpers.js';
import { classifyPool } from '../../classifier/index.js';
import { rl, done } from '../io.js';
import { validateAlgebraFactory } from '../factoryGuard.js';

interface Clients {
  publicClient: PublicClient;
  walletClient?: WalletClient;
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
      // Universal non-zero minOut enforcement
      if (p.amountOutMinimum <= 0n) {
        throw new Error('minOut_zero_forbidden');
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

// New unified adapter interface implementation
export function makeAlgebraEvmAdapter(clients: { publicClient: PublicClient; walletClient: WalletClient }, cfg: AlgebraConfig, rpc: string): IEvmSwapAdapter {
  const { publicClient, walletClient } = clients;
  const dexAdapter = makeAlgebraAdapter(clients, cfg);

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
        throw new Error('Algebra quote requires pool address');
      }

      const profileKey = plan.familyKey;
      const quoteStartTime = Date.now();

      // Factory validation (skip if plan.skipFactoryValidation is true)
      if (cfg.factory && cfg.profile && !plan.skipFactoryValidation) {
        await rl();
        let token0: Address, token1: Address;
        try {
          // Read token0/token1 from pool state (via readPoolState)
          const poolState = await readPoolState({ publicClient }, plan.pool);
          token0 = poolState.token0;
          token1 = poolState.token1;
          done();
        } catch (e) {
          done();
          throw e;
        }

        await validateAlgebraFactory(publicClient, cfg.factory, plan.pool, token0, token1);
      }

      // Clamp slippage
      const slippageBps = Math.min(plan.slippageBps ?? DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS);

      // Quote
      const quoteResult = await dexAdapter.quote({
        tokenIn: plan.tokenIn,
        tokenOut: plan.tokenOut,
        amountIn: plan.amount,
        poolAddress: plan.pool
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
        poolAddress: plan.pool,
        sqrtPriceLimitX96: 0n
      });

      const method = quoteResult.aux?.method || 'onchain_spot';
      const quote: SwapQuote = {
        amountIn: plan.amount,
        amountOut: quoteResult.amountOut,
        minOut,
        method: typeof method === 'string' ? method : 'onchain_spot',
        aux: { ...quoteResult.aux, quoteAge }
      };

      // Telemetry
      const telemetry = {
        profileKey,
        family: 'algebra',
        factory: cfg.factory,
        router: cfg.router,
        pool: plan.pool,
        quoteMethod: 'onchain_spot',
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
        execMeta: { telemetry }
      };
    },

    async execute(planned: { quote: SwapQuote; tx: { to: `0x${string}`; data: `0x${string}`; value?: bigint }; plan: SwapPlan; execMeta?: Record<string, unknown> }) {
      const { quote, tx, plan } = planned;
      const profileKey = plan.familyKey;

      // Router guard
      if (tx.to.toLowerCase() !== cfg.router.toLowerCase()) {
        throw new Error(`router_mismatch: tx.to ${tx.to} != router ${cfg.router} for profile ${profileKey}`);
      }

      if (!walletClient.account) {
        throw new Error('WalletClient has no account');
      }

      // Pre-execute telemetry
      const preTelemetry = {
        profileKey,
        family: 'algebra',
        factory: cfg.factory,
        router: cfg.router,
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
