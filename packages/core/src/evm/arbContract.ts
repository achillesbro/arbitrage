/**
 * Arbitrage contract address configuration
 */

export const DEFAULT_HYPEREVM_ARB_CONTRACT = '0xAf303781CE772F60e6DFDdBEd59b48f321B216E7' as const;

export function getArbContractAddress(): `0x${string}` {
  return process.env.ARB_CONTRACT as `0x${string}` || DEFAULT_HYPEREVM_ARB_CONTRACT;
}

