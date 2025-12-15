import { CoreEvmBridge, DaemonClient } from "@arb/hypercore";
import { TokenRegistry } from "@arb/hypercore";
import { BalanceSvc } from "@arb/hypercore";
import { CoreHttp } from "@arb/hypercore";
import { endpoints } from "@arb/hypercore";
import { privateKeyToAccount } from "viem/accounts";
import type { PublicClient, WalletClient } from "viem";

export interface BridgeAdapter {
  coreToEvm(p: { tokenSym: string; amountHuman: string }): Promise<{ txHash?: `0x${string}`; note?: string; amountCredited?: number }>;
  evmToCore(p: { tokenSym?: string; evmToken?: `0x${string}`; amountHuman: string }): Promise<{ txHash?: `0x${string}`; note?: string; amountCredited?: number }>;
}

/** Factory that reuses the same private key used on EVM side. */
export function createCoreBridgeAdapter(
  pk: `0x${string}`, 
  net: "mainnet" | "testnet" = "mainnet",
  rpcUrl?: string,
  evmPublic?: PublicClient,
  evmWallet?: WalletClient,
  daemon?: DaemonClient | null
): { registry: TokenRegistry; bridge: BridgeAdapter } {
  const { rest } = endpoints(net);
  const httpInfo = new CoreHttp(`${rest}/info`, `${rest}/exchange`);
  const registry = new TokenRegistry(httpInfo);
  const account = privateKeyToAccount(pk);
  const balanceSvc = new BalanceSvc(httpInfo, registry);
  const bridge = new CoreEvmBridge(account, net, registry, httpInfo, balanceSvc, rpcUrl, evmPublic, evmWallet, daemon ?? undefined);
  
  const adapter: BridgeAdapter = {
    coreToEvm: async (p) => {
      const r = await bridge.coreToEvm({ tokenSym: p.tokenSym, amountHuman: p.amountHuman });
      return { txHash: r.txHash, note: r.note, amountCredited: r.amountCredited };
    },
    evmToCore: async (p) => {
      const r = await bridge.evmToCore({ tokenSym: p.tokenSym, evmToken: p.evmToken, amountHuman: p.amountHuman });
      return { txHash: r.txHash, note: r.note, amountCredited: r.amountCredited };
    }
  };
  
  return { registry, bridge: adapter };
}
