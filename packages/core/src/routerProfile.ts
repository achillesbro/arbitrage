import { type Address, createPublicClient, http, type PublicClient } from "viem";
import { mainnet } from "viem/chains"; // placeholder; we pass chain config manually
import { type RouterProfile } from "./types.js";

// Known HyperSwap V3 factory (from your logs)
export const HYPERSWAP_V3_FACTORY = "0xB1c0fa0B789320044A6F623cFe5eBda9562602E3" as Address;

// HyperSwap Router01 and Router02
export const HYPERSWAP_ROUTER01 = "0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D" as Address; // Router01
export const HYPERSWAP_ROUTER02 = "0x6D99e7f6747AF2cDbB5164b6DD50e40D4fDe1e77" as Address; // Router02

// Minimal initial mapping: HyperSwap V3 → Router01 (works on-chain today)
const ROUTER_PROFILES: Record<string, Omit<RouterProfile, "codeHash">> = {
  [HYPERSWAP_V3_FACTORY.toLowerCase()]: {
    address: HYPERSWAP_ROUTER01,
    factory: HYPERSWAP_V3_FACTORY,
    routerKind: 'univ3_router01',
    spender: 'router',
    selectorOverride: "0x414bf389",   // Router01 exactInputSingle
    paramOrder: 'router01',
    wrapInMulticall: false,
    usesPath: false
  }
};

export const POOL_ABI = [{
  type: "function",
  stateMutability: "view",
  name: "factory",
  inputs: [],
  outputs: [{ name: "", type: "address" }]
}] as const;

export async function getPoolFactory(pub: PublicClient, pool: Address) {
  const factory = await pub.readContract({ address: pool, abi: POOL_ABI, functionName: "factory" }) as Address;
  return factory;
}

export async function getRouterProfileForFactory(
  pub: PublicClient,
  factory: Address
): Promise<RouterProfile> {
  const key = factory.toLowerCase();
  const base = ROUTER_PROFILES[key];
  if (!base) throw new Error(`UNSUPPORTED_FACTORY: ${factory}`);
  // Optional: verify router bytecode hash (skip for now or add later)
  const profile: RouterProfile = { ...base };
  return profile;
}

