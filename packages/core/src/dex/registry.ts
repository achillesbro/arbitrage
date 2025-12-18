import type { RouterProfile, Address } from './types.js';

/**
 * Get all unique router addresses from known profiles
 * Useful for pre-approving tokens
 */
export function getAllRouterAddresses(): Address[] {
  const routers = new Set<string>();
  
  for (const profile of ROUTER_PROFILES) {
    // Skip generic/placeholder profiles
    if (profile.router === '0x0000000000000000000000000000000000000000') continue;
    
    routers.add(profile.router.toLowerCase());
    
    // Also add execution router if different
    if (profile.meta?.executionRouter) {
      routers.add((profile.meta.executionRouter as string).toLowerCase());
    }
  }
  
  return [...routers] as Address[];
}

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
      algebraDeployer: '0x0000000000000000000000000000000000000000',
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
  {
    key: 'ultrasolid_v3',
    name: 'UltraSolid V3',
    family: 'univ3',
    router: '0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6',
    factory: '0xD883a0B7889475d362CEA8fDf588266a3da554A1',
    quoterV2: '0xb1F334c91d9fDF2AEced703463B68Ff6947821A0',
    quoterV1: '0x9893B28F3B49dcC076B036E587b7B2C1FB0BaB92',
    v3RouterVariant: 'router01_flat', // Uses Router01 encoding (0x414bf389) despite being classified as v3_tuple
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
    meta: {
      label: 'UltraSolid V3',
      variant: 'feeTiered',
      chainId: 999,
      universalRouter: '0x3ccD48e52E282ca04cEE7522c45af8587A2726c6',
      multicall: '0xADCD728C2e4663c40F3764E25624CDB1372d9190'
    }
  },
  {
    key: 'ultrasolid_v2',
    name: 'UltraSolid V2',
    family: 'univ2',
    router: '0xaF9C7c48e8489F640c6694037bA24846a1fEC60e',
    factory: '0x2658665492d0394E86d50d55050453127A28C09b',
    pathEncoding: 'v2_array',
    meta: {
      label: 'UltraSolid V2',
      chainId: 999,
      gaugeFactory: '0x29d06750F3AD1fd0E3bCff43C8Ce64e763F31519'
    }
  },
  {
    key: 'ramses_v3',
    name: 'Ramses V3',
    family: 'univ3',
    router: '0x76D91074B46fF76E04FE59a90526a40009943fd2',
    factory: '0x07E60782535752be279929e2DFfDd136Db2e6b45',
    quoterV2: '0x403Bf94fe505cA0F0b1563C350B57dCeC8303ECd',
    quoterV1: '0x5126e63dD031301ACCDf1a5137EA5CAEB1125D52',
    v3RouterVariant: 'swaprouter_tuple',
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
    meta: {
      label: 'Ramses V3',
      variant: 'feeTiered',
      chainId: 999,
      universalRouter: '0xc43b33b5DF826A48DAE764817647824ED4f476a7',
      urEnabled: true,
      tickLens: '0x3F96AF2E8184838355249b8580cbFDAafA16bA5a',
      multicall: '0xD933929feBCe5494677EC22b7e7FaCA956311d37',
      dynamicFee: true
    }
  },
  {
    key: 'ramses_v2',
    name: 'Ramses V2 (Legacy)',
    family: 'univ2',
    router: '0xdcC44285fBc236457A5cd91C2f77AD8421B0D8ED',
    factory: '0xd0a07E160511c40ccD5340e94660E9C9c01b0D27',
    pathEncoding: 'v2_array',
    meta: {
      label: 'Ramses V2 (Legacy)',
      chainId: 999,
      gaugeFactory: '0x1AD1DC4430bD55FbD19f151F6f3CDB4Bb473Fa16'
    }
  },
  {
    key: 'prjx_v3',
    name: 'Project X (UniV3)',
    family: 'univ3',
    router: '0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B',
    factory: '0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072',
    quoterV2: '0x239F11a7A3E08f2B8110D4CA9F6B95d4c8865258',
    v3RouterVariant: 'swaprouter_tuple',
    v3QuoterOrder: ['v2', 'v1'],
    pathEncoding: 'v3',
    meta: {
      label: 'Project X (UniV3)',
      variant: 'feeTiered',
      quoterPreferred: 'v2',
      execEnabled: true,
      chainId: 999
    }
  },
  {
    key: 'nest_algebra',
    name: 'Nest Exchange (Algebra)',
    family: 'algebra',
    router: '0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9',
    factory: '0xF77Bd082c627aA54591cF2f2EaA811fd1AB3b1F3',
    quoterV2: '0xBea20609A4772311c5b81F814Cd4f9ECaEF5DFAd',
    quoterV1: '0x89C3aB4F5342498e9EdAC5C43C07e9Bd9AE4DB78',
    pathEncoding: 'algebra',
    meta: {
      label: 'Nest Exchange (Algebra)',
      quoterPreferred: '0xBea20609A4772311c5b81F814Cd4f9ECaEF5DFAd',
      quoterLegacy: '0x89C3aB4F5342498e9EdAC5C43C07e9Bd9AE4DB78',
      spender: '0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9',
      algebraDeployer: '0x3842CE04380B8655A3A47Ed87eA0D311ADCa161F',
      tickLens: '0x44f1292f550e33b2ecd346ac8746E405a351c2C5',
      chainId: 999
    }
  },
];

export function getProfileByKey(key: string): RouterProfile {
  const p = ROUTER_PROFILES.find(r => r.key === key);
  if (!p) throw new Error(`RouterProfile not found: ${key}`);
  return p;
}

// DEX_PROFILES export for classifier factory-first checks
export const DEX_PROFILES = {
  ultrasolid_v3: {
    family: 'univ3' as const,
    chainId: 999,
    label: 'UltraSolid V3',
    factory: '0xD883a0B7889475d362CEA8fDf588266a3da554A1',
    router: '0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6',
    quoterV2: '0xb1F334c91d9fDF2AEced703463B68Ff6947821A0',
    quoter: '0x9893B28F3B49dcC076B036E587b7B2C1FB0BaB92',
    meta: {
      variant: 'feeTiered',
      universalRouter: '0x3ccD48e52E282ca04cEE7522c45af8587A2726c6',
      multicall: '0xADCD728C2e4663c40F3764E25624CDB1372d9190'
    }
  },
  ultrasolid_v2: {
    family: 'univ2' as const,
    chainId: 999,
    label: 'UltraSolid V2',
    factory: '0x2658665492d0394E86d50d55050453127A28C09b',
    router: '0xaF9C7c48e8489F640c6694037bA24846a1fEC60e',
    meta: {
      gaugeFactory: '0x29d06750F3AD1fd0E3bCff43C8Ce64e763F31519'
    }
  },
  ramses_v3: {
    family: 'univ3' as const,
    chainId: 999,
    label: 'Ramses V3',
    factory: '0x07E60782535752be279929e2DFfDd136Db2e6b45',
    router: '0x76D91074B46fF76E04FE59a90526a40009943fd2',
    quoterV2: '0x403Bf94fe505cA0F0b1563C350B57dCeC8303ECd',
    quoter: '0x5126e63dD031301ACCDf1a5137EA5CAEB1125D52',
    meta: {
      variant: 'feeTiered',
      universalRouter: '0xc43b33b5DF826A48DAE764817647824ED4f476a7',
      urEnabled: true,
      tickLens: '0x3F96AF2E8184838355249b8580cbFDAafA16bA5a',
      multicall: '0xD933929feBCe5494677EC22b7e7FaCA956311d37',
      dynamicFee: true
    }
  },
  ramses_v2: {
    family: 'univ2' as const,
    chainId: 999,
    label: 'Ramses V2 (Legacy)',
    factory: '0xd0a07E160511c40ccD5340e94660E9C9c01b0D27',
    router: '0xdcC44285fBc236457A5cd91C2f77AD8421B0D8ED',
    meta: {
      gaugeFactory: '0x1AD1DC4430bD55FbD19f151F6f3CDB4Bb473Fa16'
    }
  },
  prjx_v3: {
    family: 'univ3' as const,
    chainId: 999,
    label: 'Project X (UniV3)',
    factory: '0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072',
    router: '0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B',
    quoterV2: '0x239F11a7A3E08f2B8110D4CA9F6B95d4c8865258',
    meta: {
      variant: 'feeTiered',
      quoterPreferred: 'v2',
      execEnabled: true
    }
  },
  nest_algebra: {
    family: 'algebra' as const,
    chainId: 999,
    label: 'Nest Exchange (Algebra)',
    factory: '0xF77Bd082c627aA54591cF2f2EaA811fd1AB3b1F3',
    router: '0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9',
    quoterV2: '0xBea20609A4772311c5b81F814Cd4f9ECaEF5DFAd',
    quoter: '0x89C3aB4F5342498e9EdAC5C43C07e9Bd9AE4DB78',
    meta: {
      quoterPreferred: '0xBea20609A4772311c5b81F814Cd4f9ECaEF5DFAd',
      quoterLegacy: '0x89C3aB4F5342498e9EdAC5C43C07e9Bd9AE4DB78',
      spender: '0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9',
      algebraDeployer: '0x3842CE04380B8655A3A47Ed87eA0D311ADCa161F',
      tickLens: '0x44f1292f550e33b2ecd346ac8746E405a351c2C5'
    }
  },
};
