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
    meta: { chainId: 999 }
  },
  {
    key: 'kittenswap_algebra',
    name: 'Kittenswap (Algebra)',
    family: 'algebra',
    router: '0x4e73E421480a7E0C24fB3c11019254edE194f736',
    factory: '0x5f95E92c338e6453111Fc55ee66D4AafccE661A7',
    quoterV2: '0xc58874216AFe47779ADED27B8AAd77E8Bd6eBEBb',
    quoterV1: '0x3aA96eDb755C44F3E50C5408a36abb52f28326Ba',
    pathEncoding: 'algebra',
    meta: {
      quoterPreferred: '0xc58874216AFe47779ADED27B8AAd77E8Bd6eBEBb',
      quoterLegacy: '0x3aA96eDb755C44F3E50C5408a36abb52f28326Ba',
      spender: '0x4e73E421480a7E0C24fB3c11019254edE194f736',
      chainId: 999
    }
  },
  {
    key: 'hyperswap_v2',
    name: 'HyperSwap V2',
    family: 'univ2',
    router: '0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A', // Router for quoting
    factory: '0x724412C00059bf7d6ee7d4a1d0D5cd4de3ea1C48',
    pathEncoding: 'v2_array',
    meta: {
      initCodeHash: '0xc83d9df19c8c8a0a1229bd3122cbb86fd8ff56f79cc6781c15999d39425466e9',
      multicall: '0x4a6907aE3c5bbcC54829Fe64BA29dDb1A59C8E98',
      executionRouter: '0x6d99e7f6747af2cdbb5164b6dd50e40d4fde1e77', // Router for execution (multicall-enabled)
      wrapInMulticall: true, // Enable multicall wrapping for V2 swaps
      chainId: 999
    }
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
  {
    key: 'hybra_solidly',
    name: 'Hybra Solidly',
    family: 'univ2_solidly',
    router: '0x0d76Fcf33C6EDeD05696549757d136788C98CC9D',
    factory: '0x9c7397c9C5ecC400992843408D3A283fE9108009',
    pathEncoding: 'solidly_simple',
    meta: { label: 'Hybra Solidly', chainId: 999 }
  },
  {
    key: 'hybra_cl_v3',
    name: 'Hybra CL V3 (fee-tiered)',
    family: 'univ3',
    router: '0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801',
    factory: '0x2dC0Ec0F0db8bAF250eCccF268D7dFbF59346E5E',
    quoterV2: '0x9AAa88ddd409C015F3ab3F557D3B138ec3cd66C0',
    v3RouterVariant: 'swaprouter_tuple',
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
    meta: { label: 'Hybra CL V3 (fee-tiered)', variant: 'feeTiered', chainId: 999 }
  },
  {
    key: 'hybra_cl_v4',
    name: 'Hybra CL V4 (tick-spacing)',
    family: 'univ3',
    router: '0xbEc2Bf10B7172C8E5621569bD285E9adB1806426',
    factory: '0x32b9dA73215255d50D84FeB51540B75acC1324c2',
    quoterV2: '0x8CD6acfF822eE9E3240501b3CeDa64364791e4E2',
    v3RouterVariant: 'swaprouter_tuple',
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
    meta: { label: 'Hybra CL V4 (tick-spacing)', variant: 'tickSpacing', execEnabled: true, chainId: 999 }
  },
];

export function getProfileByKey(key: string): RouterProfile {
  const p = ROUTER_PROFILES.find(r => r.key === key);
  if (!p) throw new Error(`RouterProfile not found: ${key}`);
  return p;
}
