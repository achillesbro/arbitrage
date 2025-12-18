/**
 * Swap topic0 registry for impacted-pool detection.
 *
 * Loop B only needs topic0 filtering and log.address; it does not decode amounts.
 */

// Uniswap V2-like Swap(address,uint256,uint256,uint256,uint256,address)
export const TOPIC0_SWAP_V2 = '0xd78ad95fa46c994b6551d0da85fc275fe613ce37657fb8d5e3d130840159d822' as const;

// Uniswap V3-like Swap(address,address,int256,int256,uint160,uint128,int24)
export const TOPIC0_SWAP_V3 = '0xc42079f94a6350d7e6235f29174924f928cc2ac818eb64fed8004e115fbcca67' as const;

// Most Algebra forks reuse the UniV3 Swap topic0; keep a separate alias for clarity.
export const TOPIC0_SWAP_ALGEBRA = TOPIC0_SWAP_V3;

export const SWAP_TOPIC0S = [TOPIC0_SWAP_V2, TOPIC0_SWAP_V3] as const;


