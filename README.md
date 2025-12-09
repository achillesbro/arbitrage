# Arbitrage Bot - Multi-DEX Support

Monorepo for arbitrage across multiple DEX protocols on HyperEVM, supporting Uniswap V2/V3, Solidly, Algebra, and Hybra Finance variants.

## Structure

```
arbitrage/
├── packages/core/       # Shared logic (RouterProfile, adapters, classifiers)
│   ├── dex/            # DEX adapters and registry
│   ├── classifier/     # Pool classification and traits
│   └── abi/            # Contract ABIs
└── apps/cli/           # CLI tools for testing and execution
```

## Setup

```bash
# Install dependencies
pnpm i

# Copy and configure environment
cp .env.example .env
# Edit .env with your RPC_URL, PRIVATE_KEY, CHAIN_ID, WALLET_ADDRESS

# Build packages
pnpm build
```

## Run Tests

### Classify and Execute Swap

Test pool classification, quoting, and execution:

```bash
# Basic usage
POOL=<pool_address> \
TOKEN_IN=<token_in> \
TOKEN_OUT=<token_out> \
DEC_IN=<decimals> \
AMOUNT_IN=<amount> \
DEX_KEY=<dex_profile_key> \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

**Example - HyperSwap V3:**
```bash
POOL=0x3603ffebb994cc110b4186040cac3005b2cf4465 \
TOKEN_IN=0x5555555555555555555555555555555555555555 \
TOKEN_OUT=0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb \
DEC_IN=18 \
AMOUNT_IN=0.15 \
DEX_KEY=hyperswap_v3 \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

**Example - Hybra CL V3:**
```bash
POOL=0x3603ffebb994cc110b4186040cac3005b2cf4465 \
TOKEN_IN=0x5555555555555555555555555555555555555555 \
TOKEN_OUT=0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb \
DEC_IN=18 \
AMOUNT_IN=0.15 \
DEX_KEY=hybra_cl_v3 \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

**Example - Hybra CL V4:**
```bash
POOL=0x7FB49675FE9b32EF36b27895c7A1257f58a17E35 \
TOKEN_IN=0x5555555555555555555555555555555555555555 \
TOKEN_OUT=0x27eC642013bcB3D80CA3706599D3cdA04F6f4452 \
DEC_IN=18 \
AMOUNT_IN=0.1 \
DEX_KEY=hybra_cl_v4 \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

**Example - HyperSwap V2:**
```bash
POOL=<v2_pool_address> \
TOKEN_IN=<token_in> \
TOKEN_OUT=<token_out> \
DEC_IN=18 \
AMOUNT_IN=0.1 \
DEX_KEY=hyperswap_v2 \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

**Example - Kittenswap (Algebra):**
```bash
POOL=<algebra_pool_address> \
TOKEN_IN=<token_in> \
TOKEN_OUT=<token_out> \
DEC_IN=18 \
AMOUNT_IN=0.1 \
DEX_KEY=kittenswap_algebra \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

**Example - Project X (PRJX):**
```bash
POOL=<prjx_pool_address> \
TOKEN_IN=<token_in> \
TOKEN_OUT=<token_out> \
DEC_IN=18 \
AMOUNT_IN=0.1 \
DEX_KEY=prjx_v3 \
EXECUTE=true \
npx tsx apps/cli/src/classify-canary.ts
```

The script:
1. Classifies the pool (V2, V3, Solidly, Algebra, or Hybra variant)
2. Quotes the swap (with fallbacks: quoter → router simulate → spot)
3. Calculates minOut (spot-derived with 1.5% haircut if needed)
4. Encodes the swap transaction
5. Checks balance and approval
6. Executes the swap (if EXECUTE=true and PK provided)

### Legacy Canary Test

Test USDC→WHYPE swap on HyperSwap V3:

```bash
pnpm canary
```

## Environment Variables

### Required
- `RPC` or `HYPEREVM_RPC_URL` - HyperEVM RPC endpoint
- `PRIVATE_KEY` or `PK` - EOA private key (0x prefixed, required for execution)

### Optional
- `DEX_KEY` - DEX profile key (default: `hyperswap_v2`)
  - `hyperswap_v3` - HyperSwap V3 (fee-tiered)
  - `hyperswap_v2` - HyperSwap V2
  - `kittenswap_algebra` - Kittenswap (Algebra)
  - `hybra_solidly` - Hybra Solidly (ve(3,3))
  - `hybra_cl_v3` - Hybra CL V3 (fee-tiered, UniV3-like)
  - `hybra_cl_v4` - Hybra CL V4 (tick-spacing)
  - `prjx_v3` - Project X (UniV3, fee-tiered)
- `POOL` - Pool address to classify/swap
- `TOKEN_IN` - Input token address
- `TOKEN_OUT` - Output token address
- `DEC_IN` - Input token decimals (default: 6)
- `AMOUNT_IN` - Input amount as string (e.g., "0.15")
- `EXECUTE` - Set to `true` to execute swap (requires PK)
- `FORCE_RECLASSIFY` - Set to `true` to bypass cache
- `SKIP_CLASSIFICATION` - Set to `true` to skip classification (uses profile defaults)
- `TICK_SPACING` - Manual tick spacing for V4 pools (if classification fails)

## Architecture

### DEX Families

The system supports multiple DEX families with automatic classification:

- **Uniswap V2** (`univ2`) - Standard AMM pairs
  - HyperSwap V2
  - Generic Uniswap V2 Router02
- **Uniswap V3** (`univ3`) - Concentrated liquidity
  - **Fee-tiered** (`feeTiered`) - Pools with fixed fee tiers (e.g., 500, 3000, 10000)
    - HyperSwap V3
    - Hybra CL V3
    - Project X (PRJX)
  - **Tick-spacing** (`tickSpacing`) - Pools with configurable tick spacing
    - Hybra CL V4
- **Solidly** (`univ2_solidly`) - ve(3,3) protocol with stable/volatile pairs
  - Hybra Solidly
  - Generic Solidly Router
- **Algebra** (`algebra`) - Algebra protocol
  - Kittenswap
  - Generic Algebra Router

### Supported DEX Profiles

| Key | Name | Family | Execution | Notes |
|-----|------|--------|-----------|-------|
| `hyperswap_v3` | HyperSwap V3 | univ3 (fee-tiered) | ✅ | Standard UniV3 interface |
| `hyperswap_v2` | HyperSwap V2 | univ2 | ✅ | Multicall-enabled execution |
| `kittenswap_algebra` | Kittenswap | algebra | ✅ | deployer = address(0), exactInputSingle with limitSqrtPrice=0 |
| `hybra_solidly` | Hybra Solidly | univ2_solidly | ✅ | ve(3,3) protocol |
| `hybra_cl_v3` | Hybra CL V3 | univ3 (fee-tiered) | ✅ | UniV3-like interface |
| `hybra_cl_v4` | Hybra CL V4 | univ3 (tick-spacing) | ✅ | Tick-spacing based |
| `prjx_v3` | Project X (UniV3) | univ3 (fee-tiered) | ✅ | Standard UniV3 interface |

### Pool Classification

Pools are automatically classified by probing for characteristic functions:
1. **V3 fee-tiered**: `slot0()`, `fee()`, `token0()`, `token1()`
2. **V3 tick-spacing**: `slot0()`, `tickSpacing()`, no `fee()`
3. **Algebra**: `globalState()`, `token0()`, `token1()`
4. **Solidly**: `getReserves()`, `stable()`, `token0()`, `token1()`
5. **V2**: `getReserves()`, `token0()`, `token1()`

Classification uses:
- **Codehash fingerprinting** - Fast-path for known pool implementations
- **Rate limiting** - Prevents RPC overload
- **Caching** - Stores classification results locally
- **Fallback strategies** - Factory search for tick spacing discovery

### Adapter Pattern

Each DEX family has an adapter that provides:
- `quote()` - Get output amount for input (with fallbacks)
- `encodeSwap()` - Encode swap transaction calldata
- Automatic minOut calculation (spot-derived with 1.5% haircut if quoter fails)

#### Quote Fallback Chains

**V3 Fee-tiered:**
1. `quoteExactInputSingle` (QuoterV2)
2. `quoteExactInput` with path encoding (QuoterV2)
3. Router `staticcall` simulation
4. Spot price from `slot0()` (with 1.5% haircut)

**V3 Tick-spacing:**
1. `quoteExactInputSingle` with discovered `tickSpacing` (QuoterV4)
2. Spot price from `slot0()` (with 1.5% haircut)

**V2:**
1. Router `getAmountsOut`
2. Spot price from reserves (with 1.5% haircut)

**Algebra:**
1. Quoter preferred
2. Quoter legacy
3. Spot price from `globalState()`

**Solidly:**
1. Router `getAmountOut`
2. Spot price from reserves

### Safety Features

- **Non-zero minOut enforcement** - All swaps require minOut > 0
- **Spot fallback** - When quoters fail, use on-chain spot price with conservative haircut
- **Tick spacing discovery** - Automatic discovery for V4 pools (direct read + factory search across whitelist: 1, 10, 20, 25, 30, 50, 60, 100, 150, 200)
- **Rate limiting** - Prevents RPC overload with configurable limits (max 4 concurrent reads, 150ms batch delay)
- **Multicall fallback** - Sequential reads when multicall unavailable (e.g., HyperEVM)
- **Quoter validation** - Validates quoter addresses against factory addresses
- **Path encoding** - Proper encoding for multi-hop swaps (V3 path-based quoting)

### DEX-Specific Details

#### HyperSwap V3
- Factory: `0xB1c0fa0B789320044A6F623cFe5eBda9562602E3`
- Router: `0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D`
- QuoterV2: `0x03A918028f22D9E1473B7959C927AD7425A45C7C`
- Router variant: `router01_flat`

#### HyperSwap V2
- Factory: `0x724412C00059bf7d6ee7d4a1d0D5cd4de3ea1C48`
- Router (quoting): `0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A`
- Router (execution): `0x6d99e7f6747af2cdbb5164b6dd50e40d4fde1e77` (multicall-enabled)
- Multicall: `0x4a6907aE3c5bbcC54829Fe64BA29dDb1A59C8E98`

#### Kittenswap (Algebra)
- Factory: `0x5f95E92c338e6453111Fc55ee66D4AafccE661A7`
- Router: `0x4e73E421480a7E0C24fB3c11019254edE194f736`
- Quoter (preferred): `0xc58874216AFe47779ADED27B8AAd77E8Bd6eBEBb`
- Quoter (legacy): `0x3aA96eDb755C44F3E50C5408a36abb52f28326Ba`
- Execution: ✅ Enabled
- Deployer: `0x0000000000000000000000000000000000000000` (address(0))
- Quote method: Spot-based (on-chain pool state)

#### Project X (PRJX)
- Factory: `0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072`
- Router: `0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B`
- QuoterV2: `0x239F11a7A3E08f2B8110D4CA9F6B95d4c8865258`
- Router variant: `swaprouter_tuple`
- Fee-tiered pools (standard UniV3 interface)
- Execution: ✅ Enabled
- Quote method: QuoterV2 → QuoterV1 fallback → Router simulate → Spot

#### Hybra Finance

Three DEX surfaces are supported:

1. **Hybra Solidly** (`hybra_solidly`)
   - Factory: `0x9c7397c9C5ecC400992843408D3A283fE9108009`
   - Router: `0x0d76Fcf33C6EDeD05696549757d136788C98CC9D`
   - Uses standard Solidly adapter

2. **Hybra CL V3** (`hybra_cl_v3`)
   - Factory: `0x2dC0Ec0F0db8bAF250eCccF268D7dFbF59346E5E`
   - Router: `0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801`
   - Quoter: `0x9AAa88ddd409C015F3ab3F557D3B138ec3cd66C0`
   - Fee-tiered pools (standard UniV3 interface)
   - Router variant: `swaprouter_tuple`

3. **Hybra CL V4** (`hybra_cl_v4`)
   - Factory: `0x32b9dA73215255d50D84FeB51540B75acC1324c2`
   - Router: `0xbEc2Bf10B7172C8E5621569bD285E9adB1806426`
   - Quoter: `0x8CD6acfF822eE9E3240501b3CeDa64364791e4E2`
   - Tick-spacing pools (uses `tickSpacing` instead of `fee`)
   - Automatic tick spacing discovery with caching
   - Whitelisted spacings: 1, 10, 20, 25, 30, 50, 60, 100, 150, 200

## Extension Points

Future enhancements:
- Multi-hop path routing
- Gas optimization strategies
- MEV protection
- Advanced slippage protection
- Codehash fingerprint population for faster classification
