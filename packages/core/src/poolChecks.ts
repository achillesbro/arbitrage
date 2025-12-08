import { parseAbi, type Address, type PublicClient } from "viem";

// Uniswap V3 Pool ABI for checking pool existence and fee
export const POOL_CHECK_ABI = parseAbi([
  "function token0() view returns (address)",
  "function token1() view returns (address)",
  "function fee() view returns (uint24)",
  "function liquidity() view returns (uint128)",
  "function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)"
]);

export interface PoolInfo {
  token0: Address;
  token1: Address;
  fee: number;
  liquidity: bigint;
  sqrtPriceX96: bigint;
  exists: boolean;
  error?: string;
}

/**
 * Check if pool exists and verify fee tier
 */
export async function checkPool(
  pub: PublicClient,
  poolAddress: Address,
  expectedTokenIn: Address,
  expectedTokenOut: Address,
  expectedFee: number
): Promise<PoolInfo> {
  try {
    const [token0, token1, fee, liquidity, slot0] = await Promise.all([
      pub.readContract({ address: poolAddress, abi: POOL_CHECK_ABI, functionName: "token0" }) as Promise<Address>,
      pub.readContract({ address: poolAddress, abi: POOL_CHECK_ABI, functionName: "token1" }) as Promise<Address>,
      pub.readContract({ address: poolAddress, abi: POOL_CHECK_ABI, functionName: "fee" }) as Promise<number>,
      pub.readContract({ address: poolAddress, abi: POOL_CHECK_ABI, functionName: "liquidity" }) as Promise<bigint>,
      pub.readContract({ address: poolAddress, abi: POOL_CHECK_ABI, functionName: "slot0" }) as Promise<[bigint, number, number, number, number, number, boolean]>
    ]);

    const sqrtPriceX96 = slot0[0];

    // Verify token order (can be either direction)
    const tokenOrderMatch = 
      (token0.toLowerCase() === expectedTokenIn.toLowerCase() && token1.toLowerCase() === expectedTokenOut.toLowerCase()) ||
      (token0.toLowerCase() === expectedTokenOut.toLowerCase() && token1.toLowerCase() === expectedTokenIn.toLowerCase());

    if (!tokenOrderMatch) {
      throw new Error(`Pool token mismatch: expected ${expectedTokenIn}/${expectedTokenOut}, got ${token0}/${token1}`);
    }

    if (fee !== expectedFee) {
      throw new Error(`Pool fee mismatch: expected ${expectedFee}, got ${fee}`);
    }

    return {
      token0,
      token1,
      fee,
      liquidity,
      sqrtPriceX96,
      exists: true
    };
  } catch (e) {
    return {
      token0: "0x" as Address,
      token1: "0x" as Address,
      fee: 0,
      liquidity: 0n,
      sqrtPriceX96: 0n,
      exists: false,
      error: e instanceof Error ? e.message : String(e)
    };
  }
}

/**
 * Decode revert reason from error
 */
export function decodeRevertReason(error: unknown): string {
  if (error && typeof error === "object" && "data" in error) {
    const data = (error as any).data;
    if (typeof data === "string" && data.startsWith("0x")) {
      // Try to decode as Error(string)
      if (data.startsWith("0x08c379a0")) {
        // Error(string) selector
        try {
          // Skip selector (4 bytes) and offset (32 bytes), then read length and string
          const hex = data.slice(10); // Remove 0x08c379a0
          const offset = parseInt(hex.slice(0, 64), 16);
          const length = parseInt(hex.slice(offset * 2, offset * 2 + 64), 16);
          const messageHex = hex.slice(offset * 2 + 64, offset * 2 + 64 + length * 2);
          const message = Buffer.from(messageHex, "hex").toString("utf8").replace(/\0/g, "");
          return message;
        } catch {
          // Fall through
        }
      }
    }
  }
  
  if (error instanceof Error) {
    return error.message;
  }
  
  return String(error);
}

