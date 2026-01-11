# KNTQ Pools Analysis

## Filter Criteria
- **TVL > $10,000**
- **24h Volume > $5,000**

## Filtered Pools (8 pools meet criteria)

### ✅ SAFE POOLS (7 pools)

#### 1. **0xd19a88824a363e9291a6d0fc3baafa93aafc12c5**
- **Pair**: KNTQ/WHYPE
- **DEX**: Project X (PRJX)
- **Profile**: `prjx_v3` (Project X UniV3) ✅ **CONFIRMED** (cached in profileLocks.json)
- **Family**: `univ3` (fee-tiered)
- **Fee**: 10000 (1.0%)
- **Router**: `0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B`
- **TVL**: $220,277.38
- **24h Vol**: $52,359.79
- **Safety**: ✅ **SAFE** - Uses standard SwapRouter (no Universal Router)

#### 2. **0x51323f313e36a93fac2e1e929e48b961ffce5510**
- **Pair**: KNTQ/kHYPE
- **DEX**: Nest Exchange
- **Profile**: `nest_algebra` (Nest Exchange Algebra)
- **Family**: `algebra`
- **Router**: `0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9`
- **TVL**: $61,171.35
- **24h Vol**: $113,694.61
- **Safety**: ✅ **SAFE** - Uses Algebra router (no Universal Router)

#### 3. **0xc8e5ee73b80bb3f6c9b5348771de8217abd412e7**
- **Pair**: KNTQ/WHYPE
- **DEX**: Nest Exchange
- **Profile**: `nest_algebra` (Nest Exchange Algebra)
- **Family**: `algebra`
- **Router**: `0xaA26B8e5Cadd04430c32787eCC3AA325e99681e9`
- **TVL**: $42,463.49
- **24h Vol**: $13,008.95
- **Safety**: ✅ **SAFE** - Uses Algebra router (no Universal Router)

#### 4. **0xd6a698a5911c88e794f42cde64ed1b6622de60b7**
- **Pair**: KNTQ/USDC
- **DEX**: Project X (PRJX)
- **Profile**: `prjx_v3` (Project X UniV3)
- **Family**: `univ3` (fee-tiered)
- **Router**: `0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B`
- **TVL**: $36,659.00
- **24h Vol**: $15,229.95
- **Safety**: ✅ **SAFE** - Uses standard SwapRouter (no Universal Router)

#### 5. **0x0b5d40d65ec7b85e52e92010da0a6dd41ccfbedb**
- **Pair**: KNTQ/kHYPE
- **DEX**: Project X (PRJX)
- **Profile**: `prjx_v3` (Project X UniV3)
- **Family**: `univ3` (fee-tiered)
- **Router**: `0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B`
- **TVL**: $20,167.82
- **24h Vol**: $14,361.60
- **Safety**: ✅ **SAFE** - Uses standard SwapRouter (no Universal Router)

#### 6. **0x92d2fe69377ecb777e1149422ea6398031a5b179**
- **Pair**: KNTQ/WHYPE
- **DEX**: Hybra Finance
- **Profile**: `hybra_cl_v3`, `hybra_cl_v4`, or `hybra_solidly` (needs on-chain classification)
- **Family**: `univ3` or `univ2_solidly` (needs on-chain classification)
- **TVL**: $10,151.01
- **24h Vol**: $5,850.46
- **Safety**: ✅ **SAFE** - Hybra DEXes don't use Universal Router (confirmed: no UR in registry)

### ❌ UNSAFE POOLS (1 pool)

#### 7. **0x12e5f773134a6df0fcc74aedddcca0429a08eaa6** ⚠️
- **Pair**: KNTQ/WHYPE
- **DEX**: Ramses
- **Profile**: `ramses_v3` (Ramses V3) ✅ **CONFIRMED** (cached in profileLocks.json)
- **Family**: `univ3` (fee-tiered)
- **Fee**: 2500 (0.25%)
- **Router**: `0x76D91074B46fF76E04FE59a90526a40009943fd2` (standard router)
- **Universal Router**: `0xc43b33b5DF826A48DAE764817647824ED4f476a7` ⚠️
- **TVL**: $10,335.04
- **24h Vol**: $17,401.00
- **Safety**: ❌ **UNSAFE** - Uses Universal Router (`urEnabled: true`)
- **Issue**: System's `getExecutionAdapter()` prefers Universal Router when `urEnabled: true`, which caused WHYPE token loss in your experience

## Summary

- **Total filtered pools**: 8
- **Safe pools**: 7
- **Unsafe pools**: 1 (Ramses V3 with Universal Router)

## Recommendations

1. **Avoid Ramses V3 pools** that use Universal Router until the issue is resolved
2. **Focus on these safe DEXes**:
   - Project X (PRJX) - UniV3 pools ✅
   - Nest Exchange - Algebra pools ✅
   - Hybra Finance - CL V3/V4 or Solidly pools ✅

3. **Top pools by volume** (safe):
   - `0x51323f313e36a93fac2e1e929e48b961ffce5510` (KNTQ/kHYPE on Nest) - $113,694.61 24h vol
   - `0xd19a88824a363e9291a6d0fc3baafa93aafc12c5` (KNTQ/WHYPE on PRJX) - $52,359.79 24h vol
   - `0xc8e5ee73b80bb3f6c9b5348771de8217abd412e7` (KNTQ/WHYPE on Nest) - $13,008.95 24h vol

## Notes

- Ramses V3 has both a standard router (`0x76D91074B46fF76E04FE59a90526a40009943fd2`) and Universal Router (`0xc43b33b5DF826A48DAE764817647824ED4f476a7`)
- The system's `getExecutionAdapter()` function prefers Universal Router when `urEnabled: true`
- To use Ramses safely, you would need to modify the code to skip Universal Router for Ramses V3

