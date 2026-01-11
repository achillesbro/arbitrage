/**
 * KNTQ Pool Configuration
 * 
 * Static list of KNTQ pools for arbitrage detection.
 * These pools are used for screening; router/quoter info is resolved lazily during confirm/execute.
 */

import type { Address } from 'viem';

export type KntqPoolConfig =
  | {
      address: Address;
      family: 'univ3';
      token0: Address;
      token1: Address;
      fee: number;
      routerType?: string;
      router?: Address;
    }
  | {
      address: Address;
      family: 'algebra';
      token0: Address;
      token1: Address;
      deployer: Address;
      routerType?: string;
      router?: Address;
    };

export const KNTQ_POOLS: KntqPoolConfig[] = [
  // PRJX pools (UniV3)
  {
    address: '0xd19a88824a363e9291a6d0fc3baafa93aafc12c5',
    family: 'univ3',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0x5555555555555555555555555555555555555555', // WHYPE
    fee: 3000,
  },
  {
    address: '0xd6a698a5911c88e794f42cde64ed1b6622de60b7',
    family: 'univ3',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0xb88339cb7199b77e23db6e890353e22632ba630f', // USDC
    fee: 3000,
  },
  {
    address: '0xa724936715dcca62e27e7af1bd840c05664f2c66',
    family: 'univ3',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0xfd739d4e423301ce9385c1fb8850539d657c296d', // kHYPE
    fee: 3000,
  },
  {
    address: '0x0b5d40d65ec7b85e52e92010da0a6dd41ccfbedb',
    family: 'univ3',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0xfd739d4e423301ce9385c1fb8850539d657c296d', // kHYPE
    fee: 3000,
  },
  {
    address: '0xa1de601b43dab2254bf3c737c122d504bb092194',
    family: 'univ3',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0xb8ce59fc3717ada4c02eadf9682a9e934f625ebb', // USD₮0
    fee: 3000,
  },
  // Nest pools (Algebra)
  {
    address: '0x51323f313e36a93fac2e1e929e48b961ffce5510',
    family: 'algebra',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0xfd739d4e423301ce9385c1fb8850539d657c296d', // kHYPE
    deployer: '0x0000000000000000000000000000000000000000', // Will be resolved from profile
  },
  {
    address: '0xc8e5ee73b80bb3f6c9b5348771de8217abd412e7',
    family: 'algebra',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0x5555555555555555555555555555555555555555', // WHYPE
    deployer: '0x0000000000000000000000000000000000000000', // Will be resolved from profile
  },
  // Hybra Finance (UniV3, variant: hybra)
  {
    address: '0x92d2fe69377ecb777e1149422ea6398031a5b179',
    family: 'univ3',
    token0: '0x000000000000780555bd0bca3791f89f9542c2d6', // KNTQ
    token1: '0x5555555555555555555555555555555555555555', // WHYPE
    fee: 3000,
  },
];

