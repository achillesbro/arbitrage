import { encodeFunctionData, type PublicClient, type WalletClient, type Address } from 'viem';
import type { RouterProfile, DexAdapter, QuoteParamsSingle, QuoteResult, EncodeParamsSingle, EncodedSwap } from '../types.js';
import type { SwapPlan, SwapQuote, SwapResult, IEvmSwapAdapter } from '../../types.js';
import IUniswapV2Router02 from '../../abi/IUniswapV2Router02.json';
import IUniswapV2Pair from '../../abi/IUniswapV2Pair.json';
import { SPOT_MINOUT_HAIRCUT_BPS, MINOUT_REQUIRE_NONZERO, DEFAULT_DEADLINE_SEC, DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS, MAX_QUOTE_AGE_SECONDS, ENFORCE_NONZERO_MINOUT, applySlippageOut } from '../policy.js';
import { ensureApproval, trySimulate } from '../../evm/helpers.js';
import { classifyPool } from '../../classifier/index.js';
import { rl, done } from '../io.js';
import { validateUniV2Factory } from '../factoryGuard.js';

function requireMinOut(x: bigint) {
  if (MINOUT_REQUIRE_NONZERO && x === 0n) {
    throw new Error('minOut must be > 0');
  }
}

interface Clients {
  publicClient: PublicClient;
  walletClient?: WalletClient;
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
      // Compute minOut from reserves if amountOutMinimum is 0
      let amountOutMinimum = p.amountOutMinimum;
      if (amountOutMinimum === 0n && p.poolAddress) {
        try {
          const reserves = await publicClient.readContract({
            address: p.poolAddress,
            abi: IUniswapV2Pair,
            functionName: 'getReserves',
            args: []
          }) as [bigint, bigint, number];

          const [reserve0, reserve1] = reserves;
          const token0 = await publicClient.readContract({
            address: p.poolAddress,
            abi: IUniswapV2Pair,
            functionName: 'token0',
            args: []
          }) as Address;

          const zeroForOne = p.tokenIn.toLowerCase() === token0.toLowerCase();
          const amountOutSpot = zeroForOne
            ? (p.amountIn * reserve1) / reserve0
            : (p.amountIn * reserve0) / reserve1;

          amountOutMinimum = (amountOutSpot * BigInt(10_000 - SPOT_MINOUT_HAIRCUT_BPS)) / 10_000n;
        } catch {
          // If pool read fails, keep 0n and let requireMinOut throw
        }
      }

      // Universal non-zero minOut enforcement
      if (amountOutMinimum <= 0n) {
        throw new Error('minOut_zero_forbidden');
      }
      requireMinOut(amountOutMinimum);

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
            amountOutMinimum,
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

// New unified adapter interface implementation
export function makeUniV2EvmAdapter(clients: { publicClient: PublicClient; walletClient: WalletClient }, profile: RouterProfile, rpc: string): IEvmSwapAdapter {
  const { publicClient, walletClient } = clients;
  const dexAdapter = makeUniV2Adapter(clients, profile);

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

      // Factory validation (skip if plan.skipFactoryValidation is true)
      if (profile.factory && plan.pool && !plan.skipFactoryValidation) {
        await rl();
        let token0: Address, token1: Address;
        try {
          [token0, token1] = await Promise.all([
            publicClient.readContract({ address: plan.pool, abi: IUniswapV2Pair as any, functionName: 'token0', args: [] }),
            publicClient.readContract({ address: plan.pool, abi: IUniswapV2Pair as any, functionName: 'token1', args: [] })
          ]) as [Address, Address];
          done('pool.read');
        } catch (e) {
          done('pool.read');
          throw e;
        }

        await validateUniV2Factory(publicClient, profile.factory, plan.pool, token0, token1);
      }

      // Clamp slippage
      const slippageBps = Math.min(plan.slippageBps ?? DEFAULT_SLIPPAGE_BPS, MAX_SLIPPAGE_BPS);

      // Quote
      const quoteResult = await dexAdapter.quote({
        tokenIn: plan.tokenIn,
        tokenOut: plan.tokenOut,
        amountIn: plan.amount
      });

      // Check quote freshness
      const quoteAge = (Date.now() - quoteStartTime) / 1000;
      if (quoteAge > MAX_QUOTE_AGE_SECONDS) {
        throw new Error(`quote_stale: quote age ${quoteAge.toFixed(2)}s exceeds MAX_QUOTE_AGE_SECONDS ${MAX_QUOTE_AGE_SECONDS}`);
      }

      // Compute minOut
      let minOut: bigint;
      let minOutSource: string;
      if (plan.pool) {
        try {
          await rl();
          const reserves = await publicClient.readContract({
            address: plan.pool,
            abi: IUniswapV2Pair,
            functionName: 'getReserves',
            args: []
          }) as [bigint, bigint, number];
          done();

          const [reserve0, reserve1] = reserves;
          await rl('pool.token0');
          const token0 = await publicClient.readContract({
            address: plan.pool,
            abi: IUniswapV2Pair,
            functionName: 'token0',
            args: []
          }) as Address;
          done();

          const zeroForOne = plan.tokenIn.toLowerCase() === token0.toLowerCase();
          const amountOutSpot = zeroForOne
            ? (plan.amount * reserve1) / reserve0
            : (plan.amount * reserve0) / reserve1;

          minOut = (amountOutSpot * BigInt(10_000 - SPOT_MINOUT_HAIRCUT_BPS)) / 10_000n;
          minOutSource = 'spot';
        } catch {
          minOut = applySlippageOut(quoteResult.amountOut, slippageBps);
          minOutSource = 'quoter';
        }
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
        poolAddress: plan.pool
      } as EncodeParamsSingle);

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
        minOutSource,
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
        minOutSource: (planned.execMeta?.telemetry as any)?.minOutSource || 'unknown',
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
