import type { Address } from './types.js';
import IAlgebraPool from '../abi/IAlgebraPool.json';
import {
  ALGEBRA_FEE_HAIRCUT_PPM,
  ALGEBRA_STATE_TTL_MS,
  ALGEBRA_MAX_INFLIGHT,
  ALGEBRA_MIN_DELAY_MS,
  ENABLE_MULTICALL
} from './policy.js';

type Clients = {
  publicClient: any;
};

type State = {
  ts: number;
  block: bigint | undefined;
  token0: Address;
  token1: Address;
  sqrtPriceX96: bigint;
  feeBps1e6?: number; // optional, from pool state if needed later
  liquidity: bigint;
};

const stateCache = new Map<string, State>();
let inflight = 0;
let lastBatchTs = 0;

function now() {
  return Date.now();
}

async function rateLimit() {
  while (inflight >= ALGEBRA_MAX_INFLIGHT) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const since = now() - lastBatchTs;
  if (since < ALGEBRA_MIN_DELAY_MS) {
    await new Promise((r) => setTimeout(r, ALGEBRA_MIN_DELAY_MS - since));
  }
  inflight++;
}

function done() {
  inflight = Math.max(0, inflight - 1);
  lastBatchTs = now();
}

export async function readPoolState(clients: Clients, pool: Address): Promise<State> {
  const key = pool.toLowerCase();
  const cached = stateCache.get(key);
  if (cached && now() - cached.ts < ALGEBRA_STATE_TTL_MS) {
    return cached;
  }

  await rateLimit();

  try {
    // Try multicall first if enabled and available
    if (ENABLE_MULTICALL && clients.publicClient?.multicall) {
      try {
        const res = await clients.publicClient.multicall({
          contracts: [
            { address: pool, abi: IAlgebraPool as any, functionName: 'globalState' },
            { address: pool, abi: IAlgebraPool as any, functionName: 'token0' },
            { address: pool, abi: IAlgebraPool as any, functionName: 'token1' },
            { address: pool, abi: IAlgebraPool as any, functionName: 'liquidity' }
          ],
          allowFailure: true
        });

        const gs = res[0].status === 'success' ? (res[0].result as any) : undefined;
        const token0 = res[1].status === 'success' ? (res[1].result as Address) : undefined;
        const token1 = res[2].status === 'success' ? (res[2].result as Address) : undefined;
        const liq = res[3].status === 'success' ? (res[3].result as bigint) : undefined;

        if (gs && token0 && token1 && liq !== undefined) {
          const sqrtPriceX96 = gs[0] as bigint; // price
          const fee = Number(gs[2]); // uint16

          const s: State = {
            ts: now(),
            block: undefined, // can populate via getBlockNumber if desired
            token0,
            token1,
            sqrtPriceX96,
            feeBps1e6: fee * 100, // rough map (uint16 bps → ppm)
            liquidity: liq
          };

          stateCache.set(key, s);
          return s;
        }
      } catch (multicallError) {
        // Multicall not available or failed - fall through to sequential reads
      }
    }

    // Fallback: sequential reads (still rate-limited)
    // Read each field separately to avoid tuple decoding issues
    const [token0, token1, liq] = await Promise.all([
      clients.publicClient.readContract({
        address: pool,
        abi: IAlgebraPool as any,
        functionName: 'token0'
      }) as Promise<Address>,
      clients.publicClient.readContract({
        address: pool,
        abi: IAlgebraPool as any,
        functionName: 'token1'
      }) as Promise<Address>,
      clients.publicClient.readContract({
        address: pool,
        abi: IAlgebraPool as any,
        functionName: 'liquidity'
      }) as Promise<bigint>
    ]);

    // Read globalState using encodeFunctionData + call to get raw bytes, then decode manually
    // This avoids viem's tuple decoding issues
    const { encodeFunctionData } = await import('viem');
    const gsAbi = [{
      type: 'function',
      name: 'globalState',
      stateMutability: 'view',
      inputs: [],
      outputs: [
        { type: 'uint160' }, // price
        { type: 'int24' },   // tick
        { type: 'uint16' },  // fee
        { type: 'uint16' },  // timepointIndex
        { type: 'uint8' },   // communityFeeToken0
        { type: 'uint8' },   // communityFeeToken1
        { type: 'bool' }     // unlocked
      ]
    }] as const;

    const calldata = encodeFunctionData({
      abi: gsAbi,
      functionName: 'globalState',
      args: []
    });

    const result = await clients.publicClient.call({
      to: pool,
      data: calldata
    });

    if (!result.data || result.data === '0x') {
      throw new Error('globalState call returned empty data');
    }

    // Decode manually: uint160 is 20 bytes (160 bits = 20 * 8)
    // Return data format: [uint160 (32 bytes padded), int24 (32 bytes), uint16 (32 bytes), ...]
    // Each value is 32 bytes (256 bits) in ABI encoding
    const data = result.data;
    // Extract first uint160 (first 32 bytes after 0x prefix)
    // uint160 is stored as big-endian in 32 bytes (left-padded)
    const priceHex = data.slice(2, 66); // Skip '0x', take 32 bytes (64 hex chars)
    const sqrtPriceX96 = BigInt('0x' + priceHex);
    
    // Extract fee (uint16) from position 64-128 (third 32-byte slot)
    const feeHex = data.slice(130, 194); // Skip '0x' + 2*32 bytes, take next 32 bytes
    const fee = Number(BigInt('0x' + feeHex));

    const s: State = {
      ts: now(),
      block: undefined,
      token0,
      token1,
      sqrtPriceX96,
      feeBps1e6: fee * 100,
      liquidity: liq
    };

    stateCache.set(key, s);
    return s;
  } finally {
    done();
  }
}

// Pure bigint math spot quote (zero price impact), no decimals needed.
//
// Uniswap/Algebra sqrtPriceX96 is sqrt(price = amount1/amount0 in raw units).
// If zeroForOne (token0→token1): out = in * (price)
// If oneForZero (token1→token0): out = in / (price)
// where price = (sqrt^2 / Q96^2)
//
// We apply a conservative haircut in ppm to cover fees/slippage.
//
export function algebraSpotOut(amountIn: bigint, sqrtPriceX96: bigint, zeroForOne: boolean): bigint {
  const Q96 = 2n ** 96n;
  const priceX128 = sqrtPriceX96 * sqrtPriceX96; // Q192
  let out = zeroForOne
    ? (amountIn * priceX128) / (Q96 * Q96)
    : (amountIn * (Q96 * Q96)) / priceX128;

  if (ALGEBRA_FEE_HAIRCUT_PPM > 0) {
    out = (out * BigInt(1_000_000 - ALGEBRA_FEE_HAIRCUT_PPM)) / 1_000_000n;
  }

  return out;
}
