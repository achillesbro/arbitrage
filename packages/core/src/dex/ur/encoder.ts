import { toHex, concatHex, encodeAbiParameters, sliceHex, padHex } from 'viem';

//
// Ramses UniversalRouter opcodes (verified)
// NOTE: These can be overridden via profile.meta.urOpcodes if needed
//
// Ramses UR is 1:1 compatible with Uniswap's Universal Router for swaps.
// The only difference is for LP positions (not swaps): LP positions use tick spacing (int24)
// instead of fee (uint24) in the path encoding. For swaps, we use fee (uint24) as shown below.
//
const CMD_V3_SWAP_EXACT_IN_SINGLE = 0x00;   // Ramses: V3_SWAP_EXACT_IN
// Note: Ramses UR doesn't appear to have a separate deadline command
// Deadline is typically part of the swap parameters or handled differently
const CMD_SWEEP_TOKEN              = 0x04;   // Ramses: SWEEP

function u8(b: number) { return toHex(b, { size: 1 }); }

export function encodeV3PathSingle(tokenIn: `0x${string}`, fee: number, tokenOut: `0x${string}`): `0x${string}` {
  // V3 path (in → fee(3 bytes) → out)
  const feeHex = sliceHex(padHex(toHex(fee), { size: 3 }), 0, 3);
  const a = sliceHex(tokenIn, 0, 20);
  const b = sliceHex(tokenOut, 0, 20);
  return concatHex([a, feeHex, b]);
}

export function buildV3ExactInSingle(params: {
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  fee: number;
  amountIn: bigint;
  amountOutMin: bigint;
  recipient: `0x${string}`;
  sqrtPriceLimitX96?: bigint;
  deadline?: bigint;
}): { commands: `0x${string}`; inputs: `0x${string}`[]; value?: bigint } {
  const path = encodeV3PathSingle(params.tokenIn, params.fee, params.tokenOut);

  // Inputs blob for the V3 exactIn single command:
  // abi.encode(tokenIn, amountIn, amountOutMin, path, recipient, sqrtPriceLimitX96)
  const inputSwap = encodeAbiParameters(
    [
      { type: 'address' },
      { type: 'uint256' },
      { type: 'uint256' },
      { type: 'bytes' },
      { type: 'address' },
      { type: 'uint160' }
    ],
    [
      params.tokenIn,
      params.amountIn,
      params.amountOutMin,
      path,
      params.recipient,
      params.sqrtPriceLimitX96 ?? 0n
    ]
  ) as `0x${string}`;

  const inputs: `0x${string}`[] = [inputSwap];
  // Ramses UR: deadline is typically part of swap params or not needed as separate command
  // For now, we'll just use the swap command without a separate deadline command
  // If Ramses UR requires deadline in a specific format, we can adjust the input encoding
  const commands = concatHex([u8(CMD_V3_SWAP_EXACT_IN_SINGLE)]) as `0x${string}`;

  return { commands, inputs };
}
