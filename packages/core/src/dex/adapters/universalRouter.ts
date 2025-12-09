import type { PublicClient, WalletClient, Address } from 'viem';
import IUniversalRouter from '../../abi/IUniversalRouter.json';
import { makeURStrategy } from '../ur/strategy.js';
import type { URExecPlan } from '../ur/types.js';

interface Clients {
  publicClient: PublicClient;
  walletClient?: WalletClient;
}

export function makeUniversalRouterAdapter(clients: Clients, cfg: {
  urAddress: Address;
}) {
  const { publicClient, walletClient } = clients;
  const strategy = makeURStrategy();

  return {
    async simulate(plan: URExecPlan) {
      const { commands, inputs } = strategy.build(plan);
      return publicClient.simulateContract({
        address: cfg.urAddress,
        abi: IUniversalRouter as any,
        functionName: 'execute',
        args: [commands, inputs],
        account: plan.recipient,
        value: 0n
      });
    },

    async execute(plan: URExecPlan) {
      if (!walletClient) {
        throw new Error('WalletClient required for UR execution');
      }
      const { commands, inputs } = strategy.build(plan);
      // Note: walletClient should have account set via createWalletClient({ account, ... })
      // The account is not passed here but should be configured on the walletClient
      const hash = await walletClient.writeContract({
        address: cfg.urAddress,
        abi: IUniversalRouter as any,
        functionName: 'execute',
        args: [commands, inputs] as [`0x${string}`, `0x${string}`[]],
        value: 0n
      } as any);
      return { hash };
    }
  };
}
