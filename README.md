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
- **Uniswap V3** (`univ3`) - Concentrated liquidity
  - **Fee-tiered** (`feeTiered`) - Pools with fixed fee tiers (e.g., 500, 3000, 10000)
  - **Tick-spacing** (`tickSpacing`) - Pools with configurable tick spacing (Hybra V4)
- **Solidly** (`univ2_solidly`) - ve(3,3) protocol with stable/volatile pairs
- **Algebra** (`algebra`) - Algebra protocol (quote-only for now)

### Pool Classification

Pools are automatically classified by probing for characteristic functions:
1. V3 fee-tiered: `slot0()`, `fee()`, `token0()`, `token1()`
2. V3 tick-spacing: `slot0()`, `tickSpacing()`, no `fee()`
3. Algebra: `globalState()`, `token0()`, `token1()`
4. Solidly: `getReserves()`, `stable()`, `token0()`, `token1()`
5. V2: `getReserves()`, `token0()`, `token1()`

### Adapter Pattern

Each DEX family has an adapter that provides:
- `quote()` - Get output amount for input (with fallbacks)
- `encodeSwap()` - Encode swap transaction calldata
- Automatic minOut calculation (spot-derived with 1.5% haircut if quoter fails)

### Safety Features

- **Non-zero minOut enforcement** - All swaps require minOut > 0
- **Spot fallback** - When quoters fail, use on-chain spot price with conservative haircut
- **Tick spacing discovery** - Automatic discovery for V4 pools (direct read + factory search)
- **Rate limiting** - Prevents RPC overload with configurable limits
- **Multicall fallback** - Sequential reads when multicall unavailable

### Hybra Finance Support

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

3. **Hybra CL V4** (`hybra_cl_v4`)
   - Factory: `0x32b9dA73215255d50D84FeB51540B75acC1324c2`
   - Router: `0xbEc2Bf10B7172C8E5621569bD285E9adB1806426`
   - Quoter: `0x8CD6acfF822eE9E3240501b3CeDa64364791e4E2`
   - Tick-spacing pools (uses `tickSpacing` instead of `fee`)
   - Automatic tick spacing discovery with caching

## Extension Points

Future enhancements:
- Multi-hop path routing
- Gas optimization strategies
- MEV protection
- Advanced slippage protection

