import type { URExecPlan, URStrategy } from './types.js';
import { buildV3ExactInSingle } from './encoder.js';

export const makeURStrategy = (): URStrategy => ({
  build(plan: URExecPlan) {
    switch (plan.kind) {
      case 'v3_exactIn_single':
        return buildV3ExactInSingle({
          tokenIn: plan.tokenIn,
          tokenOut: plan.tokenOut,
          fee: plan.fee,
          amountIn: plan.amountIn,
          amountOutMin: plan.amountOutMin,
          recipient: plan.recipient,
          sqrtPriceLimitX96: plan.sqrtPriceLimitX96 ?? 0n,
          deadline: plan.deadline
        });
      default:
        throw new Error(`UR unsupported kind: ${plan.kind}`);
    }
  }
});
