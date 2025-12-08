import type { RouterProfile } from './types.js';

export const ROUTER_PROFILES: RouterProfile[] = [
  {
    key: 'hyperswap_v3',
    name: 'HyperSwap V3',
    family: 'univ3',
    router: '0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D',
    factory: '0xB1c0fa0B789320044A6F623cFe5eBda9562602E3',
    quoterV2: '0x03A918028f22D9E1473B7959C927AD7425A45C7C',
    quoterV1: '0xF865716B90f09268fF12B6B620e14bEC390B8139',
    v3RouterVariant: 'router01_flat',
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
  },
  {
    key: 'generic_univ3_tuple',
    name: 'Generic UniV3 SwapRouter',
    family: 'univ3',
    router: '0x0000000000000000000000000000000000000000',
    factory: '0x0000000000000000000000000000000000000000',
    quoterV2: '0x0000000000000000000000000000000000000000',
    quoterV1: '0x0000000000000000000000000000000000000000',
    v3RouterVariant: 'swaprouter_tuple',
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
  },
  {
    key: 'generic_univ2',
    name: 'Generic Uniswap V2 Router02',
    family: 'univ2',
    router: '0x0000000000000000000000000000000000000000',
    pathEncoding: 'v2_array',
  },
  {
    key: 'generic_solidly',
    name: 'Generic Solidly Router',
    family: 'univ2_solidly',
    router: '0x0000000000000000000000000000000000000000',
    pathEncoding: 'solidly_simple',
  },
  {
    key: 'generic_algebra',
    name: 'Generic Algebra Router',
    family: 'algebra',
    router: '0x0000000000000000000000000000000000000000',
    quoterV2: '0x0000000000000000000000000000000000000000',
    pathEncoding: 'algebra',
  },
];

export function getProfileByKey(key: string): RouterProfile {
  const p = ROUTER_PROFILES.find(r => r.key === key);
  if (!p) throw new Error(`RouterProfile not found: ${key}`);
  return p;
}
