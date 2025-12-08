import { createPublicClient, createWalletClient, http, type Address, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

export function makeClients(rpcUrl: string, chainId: number, privateKey: `0x${string}`) {
  const transport = http(rpcUrl);
  const chain = defineChain({
    id: chainId,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: {
      default: { http: [rpcUrl] }
    }
  });
  const account = privateKeyToAccount(privateKey);
  const pub = createPublicClient({ chain, transport });
  const wallet = createWalletClient({ chain, transport, account });
  return { pub, wallet };
}

