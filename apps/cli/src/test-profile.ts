import { config } from 'dotenv';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, '../../../.env') });

import { getProfileByKey, adapterFromProfile, applySlippageDex as applySlippage } from '@amm-arb-bot/core';
import { createPublicClient, createWalletClient, http, defineChain } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const chain = defineChain({
  id: 999,
  name: 'HyperEVM',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [process.env.RPC!] } }
});

async function main() {
  const profile = getProfileByKey(process.env.DEX_KEY ?? 'hyperswap_v3');
  const publicClient = createPublicClient({ chain, transport: http(process.env.RPC!) });
  const account = privateKeyToAccount(process.env.PK as `0x${string}`);
  const walletClient = createWalletClient({ account, chain, transport: http(process.env.RPC!) });

  const adapter = adapterFromProfile(profile, { publicClient, walletClient });

  // Hardcoded tiny example – real input will come from Dexscreener + classifier later
  const tokenIn = '0xb88339CB7199b77E23DB6E890353E22632Ba630f'; // USDC (6d)
  const tokenOut = '0x5555555555555555555555555555555555555555'; // WHYPE (18d)
  const amountIn = 5_000_000n; // 5 USDC with 6 decimals
  const fee = 3000;            // classifier will provide this later

  const quote = await adapter.quote({ tokenIn, tokenOut, amountIn, fee });
  const minOut = applySlippage(quote.amountOut);
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 120);

  const encoded = await adapter.encodeSwap({
    tokenIn,
    tokenOut,
    amountIn,
    amountOutMinimum: minOut,
    deadline,
    recipient: account.address,
    fee
  });

  console.log({ quote, minOut, calldata: encoded.data.slice(0, 20) });
}

main().catch((e) => {
  console.error('\n❌ Fatal error:', e);
  process.exit(1);
});
