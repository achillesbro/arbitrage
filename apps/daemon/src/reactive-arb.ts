import { readFileSync, existsSync } from 'fs';
import { resolve } from 'path';
import { createPublicClient, createWalletClient, http, defineChain, parseUnits, type Address } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { log } from '@arb/hypercore';
import type { EvmWsState } from './evmWsState.js';

import {
  readPoolStatesBatch,
  quoteExactIn,
  getProfileByKey,
  executeCandidateFromHype,
  buildSwapCallFromProfile,
  type ArbCandidate,
  type ArbStep,
  type PoolMeta,
  type PoolState,
  SWAP_TOPIC0S,
  usdToTokenAmount,
} from '@amm-arb-bot/core';

// ─────────────────────────────────────────────────────────────────────────────
// CONFIG
// ─────────────────────────────────────────────────────────────────────────────
const CFG = {
  WATCH_BLOCK_LAG: 1,
  MAX_IMPACTED_POOLS: 25,
  TINY_NOTIONALS_USD: [10, 25, 50],
  MIN_PROFIT_USD: 0.10,
  MIN_PROFIT_BPS: 5,
  DEADLINE_SECONDS: 10,
  MAX_TXS_PER_BLOCK: 1,
  LOG_CHUNK_SIZE: 30,
  SLIPPAGE_BPS: 5,
  FUNDING_BPS: 10,
  WHYPE_USD_FALLBACK: Number(process.env.WHYPE_USD ?? 25),
} as const;

const USE_ADAPTER_ENCODING = process.env.USE_ADAPTER_ENCODING !== 'false';

// ─────────────────────────────────────────────────────────────────────────────
// CACHES
// ─────────────────────────────────────────────────────────────────────────────
const CACHE_DIR = resolve(process.cwd(), '.cache');
const POOLS_CACHE = resolve(CACHE_DIR, 'discovered-pools.json');
const META_CACHE = resolve(CACHE_DIR, 'pool-metadata.json');
const REF_POOL_CACHE = resolve(CACHE_DIR, 'pair-ref-pool.json');
const WHYPE_ROUTE_POOLS_CACHE = resolve(CACHE_DIR, 'whype-route-pools.json');

const WHYPE = '0x5555555555555555555555555555555555555555';

const STABLES: Record<string, { decimals: number; usd: number }> = {
  '0xb88339cb7199b77e23db6e890353e22632ba630f': { decimals: 6, usd: 1 }, // USDC
  '0x111111a1a0667d36bd57c0a9f569b98057111111': { decimals: 6, usd: 1 }, // USDH
  '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb': { decimals: 6, usd: 1 }, // USDT0
  '0x5d3a1ff2b6bab83b63cd9ad0787074081a52ef34': { decimals: 18, usd: 1 }, // USDe
};

type CachedPool = { address: string };
type CachedMeta = {
  address: string;
  family: 'univ2' | 'univ3' | 'algebra' | 'solidly';
  token0: string;
  token1: string;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;
  stable?: boolean;
  dexId?: string;
};

type WhypeRoutePool = {
  pool: string;
  dexId: string;
  family: PoolMeta['family'];
  router: string;
  token0: string;
  token1: string;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;
  stable?: boolean;
  whypeIsToken0: boolean;
  liquidityUsd: number;
};

function loadJson<T>(path: string): T | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as T;
  } catch {
    return null;
  }
}

function bpsMulFloor(x: bigint, bps: number): bigint {
  return (x * (10_000n - BigInt(bps))) / 10_000n;
}

function bpsMulCeil(x: bigint, bps: number): bigint {
  return (x * (10_000n + BigInt(bps)) + 9_999n) / 10_000n;
}

function pairKey(t0: Address, t1: Address): string {
  const a = t0.toLowerCase();
  const b = t1.toLowerCase();
  return a < b ? `${a}-${b}` : `${b}-${a}`;
}

function inferProfileKeyForDex(dexId: string, family: PoolMeta['family']): string | null {
  const candidates: string[] = [];
  if (family === 'univ3') candidates.push(`${dexId}_v3`, `${dexId}_v3_tick`, `${dexId}_v3_ts`, dexId);
  if (family === 'univ2') candidates.push(`${dexId}_v2`, dexId);
  if (family === 'algebra') candidates.push(`${dexId}_algebra`, dexId);
  if (family === 'solidly') candidates.push(`${dexId}_solidly`, `${dexId}_v2`, dexId);
  for (const key of candidates) {
    try {
      getProfileByKey(key);
      return key;
    } catch {}
  }
  return null;
}

function amountInForTinyUsd(token: Address, usd: number): bigint | null {
  const tl = token.toLowerCase();
  if (tl === WHYPE.toLowerCase()) {
    const px = CFG.WHYPE_USD_FALLBACK > 0 ? CFG.WHYPE_USD_FALLBACK : 25;
    const amt = usd / px;
    return parseUnits(amt.toFixed(6), 18);
  }
  const s = STABLES[tl];
  if (s) return parseUnits(String(usd), s.decimals);
  return null;
}

function profitToUsd(profitToken: Address, profitRaw: bigint): number | null {
  const tl = profitToken.toLowerCase();
  if (tl === WHYPE.toLowerCase()) {
    const px = CFG.WHYPE_USD_FALLBACK > 0 ? CFG.WHYPE_USD_FALLBACK : 25;
    return (Number(profitRaw) / 1e18) * px;
  }
  const s = STABLES[tl];
  if (s) return Number(profitRaw) / 10 ** s.decimals;
  return null;
}

function invertExactInForExactOut(p: { meta: PoolMeta; state: PoolState; tokenIn: Address; tokenOut: Address; amountOutTarget: bigint }): bigint | null {
  const { meta, state, tokenIn, amountOutTarget } = p;
  if (amountOutTarget <= 0n) return 0n;

  let lo = 0n;
  // Start from a realistic baseline instead of 1 wei.
  let hi = 1_000_000_000_000_000_000n; // 1 WHYPE
  for (let i = 0; i < 64; i++) {
    const q = quoteExactIn(meta, state, tokenIn, hi);
    if (q && q.amountOut >= amountOutTarget) break;
    hi *= 2n;
  }
  const qHi = quoteExactIn(meta, state, tokenIn, hi);
  if (!qHi || qHi.amountOut < amountOutTarget) return null;

  for (let i = 0; i < 64; i++) {
    const mid = (lo + hi) / 2n;
    const q = quoteExactIn(meta, state, tokenIn, mid);
    if (q && q.amountOut >= amountOutTarget) hi = mid;
    else lo = mid + 1n;
  }
  return hi;
}

async function getImpactedPoolsForBlock(publicClient: any, blockNumber: bigint, addresses: Address[]): Promise<Address[]> {
  const impacted = new Set<string>();
  const topics = [SWAP_TOPIC0S as any];

  for (let i = 0; i < addresses.length; i += CFG.LOG_CHUNK_SIZE) {
    const chunk = addresses.slice(i, i + CFG.LOG_CHUNK_SIZE);
    let logs: any[] = [];
    try {
      logs = (await publicClient.getLogs({
        address: chunk as any,
        fromBlock: blockNumber,
        toBlock: blockNumber,
        topics: topics as any,
      } as any)) as any[];
    } catch (e: any) {
      log.warn({ err: e?.message ?? String(e), block: blockNumber.toString() }, 'reactive_getLogs_failed');
      continue;
    }
    for (const l of logs) {
      const a = (l?.address as string | undefined)?.toLowerCase();
      if (a) impacted.add(a);
      if (impacted.size >= CFG.MAX_IMPACTED_POOLS) break;
    }
    if (impacted.size >= CFG.MAX_IMPACTED_POOLS) break;
  }

  return [...impacted] as Address[];
}

export async function startReactiveArb(evmWs: EvmWsState): Promise<void> {
  if (process.env.REACTIVE_ARB !== 'true') {
    log.info('reactive_arb_disabled');
    return;
  }

  const pk = process.env.PRIVATE_KEY || process.env.PK;
  const rpc = process.env.ALCHEMY_HYPEREVM_HTTP || process.env.RPC || process.env.HYPEREVM_RPC_URL || 'https://rpc.hyperliquid.xyz/evm';
  const arbContract = (process.env.ARB_CONTRACT || process.env.ARB_CONTRACT_ADDRESS || process.env.SIMPLE_ARBITRAGE_ADDRESS) as Address | undefined;
  if (!pk) throw new Error('reactive_arb_missing_PRIVATE_KEY');
  if (!arbContract) throw new Error('reactive_arb_missing_ARB_CONTRACT');

  const chain = defineChain({
    id: 999,
    name: 'HyperEVM',
    nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
    contracts: { multicall3: { address: '0xcA11bde05977b3631167028862bE2a173976CA11' } },
  });

  const account = privateKeyToAccount(pk as `0x${string}`);
  const publicClient = createPublicClient({ chain, transport: http(rpc) });
  const walletClient = createWalletClient({ account, chain, transport: http(rpc) });

  const pools = loadJson<CachedPool[]>(POOLS_CACHE) ?? [];
  const metas = loadJson<CachedMeta[]>(META_CACHE) ?? [];
  const refMap = loadJson<Record<string, Address>>(REF_POOL_CACHE) ?? {};
  const whypeRoutes = loadJson<Record<string, WhypeRoutePool>>(WHYPE_ROUTE_POOLS_CACHE) ?? {};

  const metaByPool = new Map<string, PoolMeta>();
  for (const m of metas) {
    metaByPool.set(m.address.toLowerCase(), {
      address: m.address.toLowerCase() as Address,
      family: m.family,
      token0: m.token0.toLowerCase() as Address,
      token1: m.token1.toLowerCase() as Address,
      token0Decimals: m.token0Decimals,
      token1Decimals: m.token1Decimals,
      fee: m.fee,
      stable: m.stable,
      dexId: m.dexId,
    });
  }

  const universe = pools.map(p => p.address.toLowerCase() as Address);
  log.info({ pools: universe.length }, 'reactive_arb_universe_loaded');

  let inFlight = false;
  let lastExecutedTargetBlock = -1n;
  let txsThisTargetBlock = 0;

  evmWs.onNewHead(async (headBn) => {
    if (inFlight) return;
    inFlight = true;
    try {
      const targetBlock = headBn > BigInt(CFG.WATCH_BLOCK_LAG) ? headBn - BigInt(CFG.WATCH_BLOCK_LAG) : 0n;
      if (targetBlock !== lastExecutedTargetBlock) {
        txsThisTargetBlock = 0;
      }

      const t0 = Date.now();
      const impacted = await getImpactedPoolsForBlock(publicClient as any, targetBlock, universe);
      if (impacted.length === 0) return;

      // Build candidate set: impacted vs refPool only
      const pairsToEval: { impacted: Address; ref: Address; pairKey: string }[] = [];
      const poolSet = new Set<Address>();
      for (const p of impacted) poolSet.add(p);

      for (const p of impacted) {
        const meta = metaByPool.get(p.toLowerCase());
        if (!meta) continue;
        const pk = pairKey(meta.token0, meta.token1);
        const ref = (refMap[pk]?.toLowerCase() as Address | undefined);
        if (!ref || ref.toLowerCase() === p.toLowerCase()) continue;
        pairsToEval.push({ impacted: p, ref, pairKey: pk });
        poolSet.add(ref);
        if (pairsToEval.length >= CFG.MAX_IMPACTED_POOLS) break;
      }
      if (pairsToEval.length === 0) return;

      const metasToRead = [...poolSet].map(a => metaByPool.get(a.toLowerCase())).filter(Boolean) as PoolMeta[];
      const { states } = await readPoolStatesBatch(publicClient as any, metasToRead);

      log.info({ head: headBn.toString(), target: targetBlock.toString(), impacted: impacted.length }, 'reactive_impacted_pools');

      type Best = {
        impacted: Address;
        ref: Address;
        pairKey: string;
        buyPool: Address;
        sellPool: Address;
        startToken: Address;
        midToken: Address;
        amountInStart: bigint;
        q1Out: bigint;
        q2Out: bigint;
        profit: bigint;
        profitBps: number;
        profitUsd: number;
      };
      let best: Best | null = null;

      for (const it of pairsToEval) {
        const mImp = metaByPool.get(it.impacted.toLowerCase());
        const mRef = metaByPool.get(it.ref.toLowerCase());
        const sImp = mImp ? (states.get(mImp.address) ?? states.get(mImp.address.toLowerCase() as Address)) : undefined;
        const sRef = mRef ? (states.get(mRef.address) ?? states.get(mRef.address.toLowerCase() as Address)) : undefined;
        if (!mImp || !mRef || !sImp || !sRef) continue;

        const dirs: Array<{ buy: { m: PoolMeta; s: PoolState; pool: Address }; sell: { m: PoolMeta; s: PoolState; pool: Address } }> = [
          { buy: { m: mImp, s: sImp, pool: it.impacted }, sell: { m: mRef, s: sRef, pool: it.ref } },
          { buy: { m: mRef, s: sRef, pool: it.ref }, sell: { m: mImp, s: sImp, pool: it.impacted } },
        ];

        for (const dir of dirs) {
          for (const startToken of [mImp.token0, mImp.token1] as Address[]) {
            const midToken = startToken.toLowerCase() === mImp.token0.toLowerCase() ? mImp.token1 : mImp.token0;
            for (const usdNotional of CFG.TINY_NOTIONALS_USD) {
              const amtIn = amountInForTinyUsd(startToken, usdNotional);
              if (!amtIn) continue;

              const q1 = quoteExactIn(dir.buy.m, dir.buy.s, startToken, amtIn);
              if (!q1 || q1.amountOut === 0n) continue;
              const q2 = quoteExactIn(dir.sell.m, dir.sell.s, midToken, q1.amountOut);
              if (!q2 || q2.amountOut === 0n) continue;

              const profit = q2.amountOut - amtIn;
              if (profit <= 0n) continue;
              const profitBps = Number((profit * 10_000n) / amtIn);
              if (profitBps < CFG.MIN_PROFIT_BPS) continue;
              const profitUsd = profitToUsd(startToken, profit);
              if (profitUsd === null || profitUsd < CFG.MIN_PROFIT_USD) continue;

              if (!best || profitUsd > best.profitUsd) {
                best = {
                  impacted: it.impacted,
                  ref: it.ref,
                  pairKey: it.pairKey,
                  buyPool: dir.buy.pool,
                  sellPool: dir.sell.pool,
                  startToken,
                  midToken,
                  amountInStart: amtIn,
                  q1Out: q1.amountOut,
                  q2Out: q2.amountOut,
                  profit,
                  profitBps,
                  profitUsd,
                };
              }
            }
          }
        }
      }

      const decisionMs = Date.now() - t0;
      if (!best) {
        log.info({ target: targetBlock.toString(), decisionMs }, 'reactive_no_candidate');
        return;
      }

      log.info(
        {
          head: headBn.toString(),
          target: targetBlock.toString(),
          pairKey: best.pairKey,
          impacted: best.impacted,
          ref: best.ref,
          buyPool: best.buyPool,
          sellPool: best.sellPool,
          startToken: best.startToken,
          profitUsd: best.profitUsd,
          profitBps: best.profitBps,
          amountIn: best.amountInStart.toString(),
          decisionMs,
        },
        'reactive_best'
      );

      if (txsThisTargetBlock >= CFG.MAX_TXS_PER_BLOCK) return;

      const now = Math.floor(Date.now() / 1000);
      const deadline = now + CFG.DEADLINE_SECONDS;
      const deadlineBig = BigInt(deadline);

      const buyMeta = metaByPool.get(best.buyPool.toLowerCase());
      const sellMeta = metaByPool.get(best.sellPool.toLowerCase());
      const buyState = buyMeta ? (states.get(buyMeta.address) ?? states.get(buyMeta.address.toLowerCase() as Address)) : undefined;
      const sellState = sellMeta ? (states.get(sellMeta.address) ?? states.get(sellMeta.address.toLowerCase() as Address)) : undefined;
      if (!buyMeta || !sellMeta || !buyState || !sellState) return;

      const buyKey = inferProfileKeyForDex(buyMeta.dexId ?? '', buyMeta.family);
      const sellKey = inferProfileKeyForDex(sellMeta.dexId ?? '', sellMeta.family);
      if (!buyKey || !sellKey) return;
      const buyProfile = getProfileByKey(buyKey);
      const sellProfile = getProfileByKey(sellKey);

      const encodeSwapStep = async (p: {
        profileKey: string;
        pool: Address;
        meta: PoolMeta;
        tokenIn: Address;
        tokenOut: Address;
        amountIn: bigint;
        minOut: bigint;
      }): Promise<ArbStep> => {
        if (!USE_ADAPTER_ENCODING) {
          throw new Error('manual_encoding_disabled: set USE_ADAPTER_ENCODING=true (default) to use adapter parity');
        }
        const enc = await buildSwapCallFromProfile({
          profileKey: p.profileKey,
          pool: p.pool,
          tokenIn: p.tokenIn,
          tokenOut: p.tokenOut,
          amountIn: p.amountIn,
          minOut: p.minOut,
          recipient: arbContract,
          deadline: deadlineBig,
          publicClient,
          fee: p.meta.fee,
          stable: p.meta.stable,
        });
        return { target: enc.to, value: enc.value.toString(), data: enc.data };
      };

      const minMidOut = bpsMulFloor(best.q1Out, CFG.SLIPPAGE_BPS);
      const minFinalOut = bpsMulFloor(best.q2Out, CFG.SLIPPAGE_BPS);

      const steps: ArbStep[] = [];

      // Funding if startToken != WHYPE: WHYPE -> startToken
      let amountHypeIn: bigint;
      if (best.startToken.toLowerCase() === WHYPE.toLowerCase()) {
        amountHypeIn = best.amountInStart;
      } else {
        const route = whypeRoutes[best.startToken.toLowerCase()];
        if (!route) return;
        const routeMeta = metaByPool.get(route.pool.toLowerCase());
        const routeState = routeMeta ? (states.get(routeMeta.address) ?? states.get(routeMeta.address.toLowerCase() as Address)) : undefined;
        if (!routeMeta || !routeState) return;

        const needed = invertExactInForExactOut({
          meta: routeMeta,
          state: routeState,
          tokenIn: WHYPE as Address,
          tokenOut: best.startToken,
          amountOutTarget: best.amountInStart,
        });
        if (needed === null) return;
        amountHypeIn = bpsMulCeil(needed, CFG.FUNDING_BPS);

        const routeKey = inferProfileKeyForDex(routeMeta.dexId ?? '', routeMeta.family);
        if (!routeKey) return;
        steps.push(
          await encodeSwapStep({
            profileKey: routeKey,
            pool: routeMeta.address,
            meta: routeMeta,
            tokenIn: WHYPE as Address,
            tokenOut: best.startToken,
            amountIn: amountHypeIn,
            minOut: best.amountInStart,
          })
        );
      }

      // Arb steps (amountIn2 uses minMidOut to ensure availability)
      steps.push(
        await encodeSwapStep({
          profileKey: buyKey,
          pool: buyMeta.address,
          meta: buyMeta,
          tokenIn: best.startToken,
          tokenOut: best.midToken,
          amountIn: best.amountInStart,
          minOut: minMidOut,
        })
      );
      steps.push(
        await encodeSwapStep({
          profileKey: sellKey,
          pool: sellMeta.address,
          meta: sellMeta,
          tokenIn: best.midToken,
          tokenOut: best.startToken,
          amountIn: minMidOut,
          minOut: minFinalOut,
        })
      );

      // Settlement if startToken != WHYPE: startToken -> WHYPE (use minFinalOut as amountIn)
      if (best.startToken.toLowerCase() !== WHYPE.toLowerCase()) {
        const route = whypeRoutes[best.startToken.toLowerCase()];
        if (!route) return;
        const routeMeta = metaByPool.get(route.pool.toLowerCase());
        const routeState = routeMeta ? (states.get(routeMeta.address) ?? states.get(routeMeta.address.toLowerCase() as Address)) : undefined;
        if (!routeMeta || !routeState) return;
        const qSettle = quoteExactIn(routeMeta, routeState, best.startToken, minFinalOut);
        if (!qSettle || qSettle.amountOut === 0n) return;
        const minWhypeOut = bpsMulFloor(qSettle.amountOut, CFG.SLIPPAGE_BPS);

        const routeKey = inferProfileKeyForDex(routeMeta.dexId ?? '', routeMeta.family);
        if (!routeKey) return;
        steps.push(
          await encodeSwapStep({
            profileKey: routeKey,
            pool: routeMeta.address,
            meta: routeMeta,
            tokenIn: best.startToken,
            tokenOut: WHYPE as Address,
            amountIn: minFinalOut,
            minOut: minWhypeOut,
          })
        );
      }

      const whypePrice = CFG.WHYPE_USD_FALLBACK > 0 ? CFG.WHYPE_USD_FALLBACK : 25;
      const minHypeProfit = usdToTokenAmount(CFG.MIN_PROFIT_USD, whypePrice, 18);

      const candidate: ArbCandidate = {
        ts: Date.now(),
        mode: 'loopB_reactive',
        pairKey: best.pairKey,
        refPool: best.ref,
        amountHypeIn: amountHypeIn.toString(),
        minHypeProfit: minHypeProfit.toString(),
        deadline,
        steps,
        netProfitBps: best.profitBps,
        netProfitUsd: best.profitUsd,
        gasUsd: 0,
        notes: ['loopB_local_quote'],
      };

      log.info({ target: targetBlock.toString(), steps: candidate.steps.length, amountHypeIn: candidate.amountHypeIn }, 'reactive_execute');
      await executeCandidateFromHype(
        { publicClient: publicClient as any, walletClient: walletClient as any },
        candidate,
        { arbContract, account, chain }
      );

      txsThisTargetBlock++;
      lastExecutedTargetBlock = targetBlock;
    } catch (e: any) {
      log.warn({ err: e?.message ?? String(e) }, 'reactive_arb_error');
    } finally {
      inFlight = false;
    }
  });

  log.info('reactive_arb_started');
}


