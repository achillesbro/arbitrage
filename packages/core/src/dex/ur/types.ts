export type URExecPlan = {
  kind: 'v3_exactIn_single'; // extensible later (v3_exactOut_single, mixed, with wrap/unwrap, etc.)
  tokenIn: `0x${string}`;
  tokenOut: `0x${string}`;
  fee: number;                 // read from pool
  amountIn: bigint;
  amountOutMin: bigint;        // non-zero per policy
  recipient: `0x${string}`;
  sqrtPriceLimitX96?: bigint;  // default 0n
  deadline?: bigint;           // optional: if supported by UR command set
};

export type URStrategy = {
  build(plan: URExecPlan): { commands: `0x${string}`; inputs: `0x${string}`[]; value?: bigint };
};
