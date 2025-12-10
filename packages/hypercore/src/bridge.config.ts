export type Net = "mainnet" | "testnet";
export type BridgeMode = "transfer" | "depositContract";

/**
 * Bridge addresses/config per network.
 * - coreDepositWallet: HyperEVM contract that accepts deposits to credit Core.
 * - erc20s: optional overrides for ERC-20 addresses by symbol (if registry lacks evmContract).
 */
export const BRIDGE_CONFIG: Record<Net, {
  coreDepositWallet: `0x${string}`;
  erc20s?: Record<string, `0x${string}`>;
}> = {
  mainnet: {
    coreDepositWallet: "0x0000000000000000000000000000000000000000", // TODO: set canonical address
    erc20s: {}
  },
  testnet: {
    coreDepositWallet: "0x0000000000000000000000000000000000000000", // TODO: set testnet address
    erc20s: {}
  }
};
