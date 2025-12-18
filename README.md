# Arbitrage Bot - Multi-DEX & HyperCore Integration

Monorepo for arbitrage across multiple DEX protocols on HyperEVM and Hyperliquid Core, supporting:
- **EVM DEXes**: Uniswap V2/V3, Solidly, Algebra, and Hybra Finance variants
- **HyperCore**: Spot trading, market data, and bridging on Hyperliquid Core

## Structure

```
arbitrage/
├── packages/
│   ├── core/              # Shared logic (RouterProfile, adapters, classifiers)
│   │   ├── dex/           # EVM DEX adapters and registry
│   │   ├── classifier/    # Pool classification and traits
│   │   ├── evm/           # EVM helpers (caches, WS confirmation)
│   │   └── abi/           # Contract ABIs
│   └── hypercore/         # Hyperliquid Core integration
│       ├── registry.ts    # Token and pair registry
│       ├── balances.ts    # Balance fetching
│       ├── market.ts      # Market data (L2 book)
│       ├── orders.ts      # Order placement and management
│       ├── orchestrator.ts # Multi-hop routing and acquisition
│       ├── bridge.ts      # Core ↔ EVM bridging
│       └── daemonClient.ts # IPC client for daemon communication
├── apps/
│   ├── cli/               # CLI tools for testing and execution
│   │   ├── classify-canary.ts    # EVM single-swap testing
│   │   ├── arb-execute.ts        # Atomic 2-leg arbitrage execution
│   │   ├── arb-contract.ts       # Contract management (fund, withdraw, approve)
│   │   ├── core-acquire-canary.ts # Core multi-hop acquisition testing
│   │   └── bridge-canary.ts      # Core↔EVM bridge testing
│   └── daemon/            # Background daemon for hot WS connections
├── contracts/             # Solidity contracts
│   └── SimpleArbitrage.sol # Atomic DEX↔DEX arbitrage contract
├── contracts-foundry/     # Foundry deployment scripts
└── data/                  # Persistent caches (auto-generated)
    ├── poolTraits.json    # Pool classification cache
    ├── profileLocks.json  # Pool→DEX profile mapping
    ├── poolMetadata.json  # Pool token0/token1/fee cache
    ├── tokenMetadata.json # Token symbol/decimals cache
    ├── contractApprovals.json # Contract approval cache
    └── routerWhitelist.json   # Router whitelist cache
```

## Setup

```bash
# Install dependencies
pnpm i

# Copy and configure environment
cp .env.example .env
# Edit .env with your:
# - RPC_URL (HyperEVM RPC endpoint)
# - PRIVATE_KEY (EOA private key, works for both EVM and Core)
# - CHAIN_ID, WALLET_ADDRESS (optional)

# Build packages
pnpm build
```

## Testing

### EVM Swap Testing (Classify and Execute)

Test pool classification, quoting, and execution on EVM DEXes:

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

### HyperCore Spot Trading Testing

Test multi-hop token acquisition and selling on Hyperliquid Core:

```bash
# Acquire tokens (handles 1-hop and 2-hop routing automatically)
pnpm --filter @amm-arb-bot/cli core:acquire:buy \
  --target=HYPE --usd=25

# Sell tokens to best stable
pnpm --filter @amm-arb-bot/cli core:acquire:sell \
  --target=HYPE --base=0.35

# Custom acquisition
pnpm exec tsx apps/cli/src/core-acquire-canary.ts \
  --mode=buy --target=KHYPE --usd=12 --stables=USDH,USDC
```

## Architecture

### EVM DEX Integration

#### DEX Families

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

#### Supported DEX Profiles

| Key | Name | Family | Execution | Notes |
|-----|------|--------|-----------|-------|
| `hyperswap_v3` | HyperSwap V3 | univ3 (fee-tiered) | ✅ | Standard UniV3 interface |
| `hyperswap_v2` | HyperSwap V2 | univ2 | ✅ | Multicall-enabled execution |
| `ultrasolid_v3` | UltraSolid V3 | univ3 (fee-tiered) | ✅ | SwapRouter variant |
| `ultrasolid_v2` | UltraSolid V2 | univ2 | ✅ | Direct Router02 (no multicall) |
| `kittenswap_algebra` | Kittenswap | algebra | ✅ | deployer = address(0), exactInputSingle with limitSqrtPrice=0 |
| `hybra_solidly` | Hybra Solidly | univ2_solidly | ✅ | ve(3,3) protocol |
| `hybra_cl_v3` | Hybra CL V3 | univ3 (fee-tiered) | ✅ | UniV3-like interface |
| `hybra_cl_v4` | Hybra CL V4 | univ3 (tick-spacing) | ✅ | Tick-spacing based |
| `prjx_v3` | Project X (UniV3) | univ3 (fee-tiered) | ✅ | Standard UniV3 interface |

#### Pool Classification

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

### HyperCore Integration

#### Key Concepts

**Asset IDs:**
- **Spot pairs**: `assetId = 10000 + pairIndex`
  - Example: Pair index 107 → assetId 10107
  - Pair index comes from the `universe` array in `spotMeta` response

**Pair Identification:**
- **Explicit names**: `"PURR/USDC"` - direct mapping
- **Index names**: `"@107"` - reconstructed from token metadata
  - Registry reconstructs to `BASE/QUOTE` using token symbols
  - Example: `@107` with tokens `[150, 0]` → `HYPE/USDC`

**Price and Size Formatting:**
- **Price**: Maximum 5 significant figures, max `(8 - szDecimals)` decimal places
- **Size**: Must respect `szDecimals` of the base token
- Utilities in `utils.ts` handle formatting automatically

#### Services

- **Token Registry**: Load and query spot token metadata and trading pairs
- **Balances**: Fetch user token balances with proper decimal handling
- **Market Data**: Get best bid/ask prices from L2 order book (with REST fallback to `allMids`)
- **Orders**: Place, cancel, and monitor limit orders (IOC/GTC) with automatic price crossing for IOC
- **Bridge**: Bidirectional token transfers between Core and EVM with event-based verification

#### Order Placement Features

The orchestrator (`orchestrator.ts`) provides:
- **Multi-hop routing**: Automatically finds 1-hop or 2-hop routes using held stables
- **Balance-aware**: Fetches fresh balances and selects best available route
- **Price aggression**: Configurable BPS-based price improvement for immediate fills
- **Staleness gates**: Prevents executing stale routes with configurable mid-price drift tolerance
- **Minimum value enforcement**: Ensures routes meet minimum notional requirements
- **Formatting**: Automatic price/size formatting using utilities

## Usage Examples

### EVM Swap (Programmatic)

```typescript
import { makeEvmAdapter, classifyPool } from "@amm-arb-bot/core";
import { createPublicClient, createWalletClient, http } from "viem";

const publicClient = createPublicClient({ chain, transport: http(rpc) });
const walletClient = createWalletClient({ chain, transport: http(rpc), account });

// Classify pool
const traits = await classifyPool(pool, { rpc });

// Create adapter
const adapter = makeEvmAdapter({
  publicClient,
  walletClient
}, {
  profileKey: "hyperswap_v3",
  pool,
  tokenIn,
  tokenOut
});

// Plan and quote
const { quote, tx } = await adapter.planAndQuote({
  familyKey: "hyperswap_v3",
  pool,
  tokenIn,
  tokenOut,
  amount: parseUnits("0.15", 18),
  side: "exactIn",
  recipient: walletClient.account.address
});

// Execute
const result = await adapter.execute({ quote, tx, plan });
```

### HyperCore Trading (Programmatic)

```typescript
import { acquireBaseFast, sellBaseToStableFast } from "@arb/hypercore/orchestrator";
import { TokenRegistry, MarketData, OrderSvc, BalanceSvc, CoreHttp, endpoints } from "@arb/hypercore";

// Initialize services
const { rest } = endpoints("mainnet");
const http = new CoreHttp(`${rest}/info`, `${rest}/exchange`);
const registry = new TokenRegistry(http);
await registry.load();
const market = new MarketData(http);
const orders = new OrderSvc(privateKey);
const balances = new BalanceSvc(http, registry);

// Create environment dependencies
const deps = {
  user: walletAddress,
  registry,
  market: { bestBidAsk: (pair) => market.bestBidAsk({ ...registry.requirePairBySymbols(pair.base, pair.quote) }) },
  balances: { fetchAll: (user) => balances.fetchAll(user).then(bals => new Map(bals.map(b => [b.symbol, { free: b.free, decimals: b.decimals }]))) },
  orders,
  log: console.log
};

// Acquire tokens (handles 1-hop and 2-hop routing automatically)
const result = await acquireBaseFast(
  deps,
  "HYPE",
  { kind: "usd", usd: 25 }, // or { kind: "base", amount: 0.9 }
  { preferredStables: ["USDH", "USDC"], minUsd: 10 }
);

// Sell tokens
const sellResult = await sellBaseToStableFast(
  deps,
  "HYPE",
  0.5,
  { preferredStables: ["USDH", "USDC"] }
);
```

### Direct HyperCore API Usage

```typescript
import { TokenRegistry, BalanceSvc, MarketData, OrderSvc, CoreHttp, endpoints } from "@arb/hypercore";
import { privateKeyToAccount } from "viem/accounts";

const { rest } = endpoints("mainnet");
const httpc = new CoreHttp(`${rest}/info`, `${rest}/exchange`);

// Load registry
const registry = new TokenRegistry(httpc);
await registry.load();

// Get pair
const pair = registry.requirePairBySymbols("HYPE", "USDC");

// Fetch balances
const balances = new BalanceSvc(httpc, registry);
const userBalances = await balances.fetchAll("0x...");

// Get market data
const market = new MarketData(httpc);
const bba = await market.bestBidAsk({
  baseId: pair.baseId,
  quoteId: pair.quoteId,
  pairIndex: pair.pairIndex
});

// Place order
const account = privateKeyToAccount("0x...");
const orders = new OrderSvc(account);
const result = await orders.placeLimitIOC({
  assetId: pair.assetId,
  isBuy: true,
  limitPx: 27.92,
  sz: 0.36,
  szDecimals: 2, // From base token metadata
  tif: "IOC"
});
```

## Environment Variables

### Required
- `RPC` or `HYPEREVM_RPC_URL` - HyperEVM RPC endpoint (for EVM swaps)
- `PRIVATE_KEY` or `PK` - EOA private key (0x prefixed, works for both EVM and Core)

### Optional (EVM Swaps)
- `DEX_KEY` - DEX profile key (default: `hyperswap_v2`)
  - `hyperswap_v3` - HyperSwap V3 (fee-tiered)
  - `hyperswap_v2` - HyperSwap V2
  - `ultrasolid_v3` - UltraSolid V3 (fee-tiered)
  - `ultrasolid_v2` - UltraSolid V2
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

## Safety Features

### EVM Swaps
- **Non-zero minOut enforcement** - All swaps require minOut > 0
- **Spot fallback** - When quoters fail, use on-chain spot price with conservative haircut
- **Tick spacing discovery** - Automatic discovery for V4 pools (direct read + factory search across whitelist: 1, 10, 20, 25, 30, 50, 60, 100, 150, 200)
- **Rate limiting** - Prevents RPC overload with configurable limits (max 4 concurrent reads, 150ms batch delay)
- **Multicall fallback** - Sequential reads when multicall unavailable
- **Quoter validation** - Validates quoter addresses against factory addresses
- **Path encoding** - Proper encoding for multi-hop swaps (V3 path-based quoting)

### HyperCore Orders
- **Multi-hop routing** - Automatically finds optimal 1-hop or 2-hop routes from held stables
- **Price aggression** - Configurable BPS-based price improvement (default: +3bps buy, -1bps sell)
- **Staleness protection** - Validates market data freshness before executing second hop (default: 30 bps drift tolerance)
- **Minimum value enforcement** - Ensures routes meet $10 minimum notional
- **Rate limiting** - Automatic retry with exponential backoff (100ms → 200ms → 400ms → 800ms)
- **Error extraction** - Structured error messages from order responses
- **Formatting validation** - Automatic price/size formatting per Hyperliquid rules
- **Balance checks** - Pre-flight balance validation with detailed error messages

## DEX-Specific Details

### HyperSwap V3
- Factory: `0xB1c0fa0B789320044A6F623cFe5eBda9562602E3`
- Router: `0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D`
- QuoterV2: `0x03A918028f22D9E1473B7959C927AD7425A45C7C`
- Router variant: `router01_flat`

### HyperSwap V2
- Factory: `0x724412C00059bf7d6ee7d4a1d0D5cd4de3ea1C48`
- Router (quoting): `0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A`
- Router (execution): `0x6d99e7f6747af2cdbb5164b6dd50e40d4fde1e77` (multicall-enabled)
- Multicall: `0x4a6907aE3c5bbcC54829Fe64BA29dDb1A59C8E98`

### UltraSolid

Two DEX surfaces are supported:

1. **UltraSolid V3** (`ultrasolid_v3`)
   - Factory: `0xD883a0B7889475d362CEA8fDf588266a3da554A1`
   - Router: `0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6`
   - QuoterV2: `0xb1F334c91d9fDF2AEced703463B68Ff6947821A0`
   - QuoterV1: `0x9893B28F3B49dcC076B036E587b7B2C1FB0BaB92`
   - Router variant: `swaprouter_tuple`
   - Fee-tiered pools (standard UniV3 interface)
   - Universal Router: `0x3ccD48e52E282ca04cEE7522c45af8587A2726c6`
   - Multicall: `0xADCD728C2e4663c40F3764E25624CDB1372d9190`

2. **UltraSolid V2** (`ultrasolid_v2`)
   - Factory: `0x2658665492d0394E86d50d55050453127A28C09b`
   - Router: `0xaF9C7c48e8489F640c6694037bA24846a1fEC60e`
   - Direct Router02 (no multicall wrapper)
   - Gauge Factory: `0x29d06750F3AD1fd0E3bCff43C8Ce64e763F31519`

### Kittenswap (Algebra)
- Factory: `0x5f95E92c338e6453111Fc55ee66D4AafccE661A7`
- Router: `0x4e73E421480a7E0C24fB3c11019254edE194f736`
- Quoter (preferred): `0xc58874216AFe47779ADED27B8AAd77E8Bd6eBEBb`
- Quoter (legacy): `0x3aA96eDb755C44F3E50C5408a36abb52f28326Ba`
- Deployer: `0x0000000000000000000000000000000000000000`

### Project X (PRJX)
- Factory: `0xFf7B3e8C00e57ea31477c32A5B52a58Eea47b072`
- Router: `0x1EbDFC75FfE3ba3de61E7138a3E8706aC841Af9B`
- QuoterV2: `0x239F11a7A3E08f2B8110D4CA9F6B95d4c8865258`
- Router variant: `swaprouter_tuple`

### Hybra Finance

Three DEX surfaces are supported:

1. **Hybra Solidly** (`hybra_solidly`)
   - Factory: `0x9c7397c9C5ecC400992843408D3A283fE9108009`
   - Router: `0x0d76Fcf33C6EDeD05696549757d136788C98CC9D`

2. **Hybra CL V3** (`hybra_cl_v3`)
   - Factory: `0x2dC0Ec0F0db8bAF250eCccF268D7dFbF59346E5E`
   - Router: `0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801`
   - Quoter: `0x9AAa88ddd409C015F3ab3F557D3B138ec3cd66C0`
   - Fee-tiered pools (standard UniV3 interface)

3. **Hybra CL V4** (`hybra_cl_v4`)
   - Factory: `0x32b9dA73215255d50D84FeB51540B75acC1324c2`
   - Router: `0xbEc2Bf10B7172C8E5621569bD285E9adB1806426`
   - Quoter: `0x8CD6acfF822eE9E3240501b3CeDa64364791e4E2`
   - Tick-spacing pools with automatic discovery

## HyperCore API Reference

### Info Endpoints
- `spotMeta`: Returns `{ tokens: [...], universe: [...] }`
- `spotClearinghouseState`: Returns `{ balances: [...] }`
- `l2Book`: Returns `{ coin: "@107", levels: [[bids...], [asks...]] }`
- `allMids`: Returns `{ "@107": "27.915", ... }` (fallback for market data)

### Exchange Endpoints
- Order placement: `POST /exchange` with `{ action: { type: "order", orders: [...] }, nonce, signature }`
- Order cancellation: `POST /exchange` with `{ action: { type: "cancel", cancels: [...] }, ... }`
- Spot send: `POST /exchange` with `{ action: { type: "spotSend", ... }, ... }`

### Error Handling

**EVM Swaps:**
- Throws errors for insufficient balance, slippage, or execution failures
- Returns structured error messages with transaction details

**HyperCore Orders:**
- `PlaceResult` includes `{ ok: boolean, orderId?: string, err?: string }`
- Common errors:
  - `"Order must have minimum value of $10."` - Order too small
  - `"Order price too far from oracle"` - Price validation failed
  - `"Insufficient spot balance"` - Not enough balance
  - `"Order could not immediately match"` - IOC order didn't fill (no liquidity)

## Testing

```bash
# Run HyperCore unit tests
pnpm --filter @arb/hypercore test

# Test EVM swap
POOL=0x... TOKEN_IN=0x... TOKEN_OUT=0x... AMOUNT_IN=0.1 DEX_KEY=hyperswap_v3 \
  npx tsx apps/cli/src/classify-canary.ts

# Test Core spot trading
pnpm --filter @amm-arb-bot/cli core:canary \
  --base=HYPE --quote=USDC --side=buy --quoteAmount=10
```

## Notes

### EVM
- Same private key works across all DEXes
- Profile locking prevents accidental re-classification of pools
- Classification cache speeds up repeated queries

### HyperCore
- Minimum order size: 10 USD (or 10 quote token units)
- Same private key works for both Core and EVM (same address derivation)
- Pair indices are zero-based in the `universe` array
- Market data is cached for 1-2 seconds to reduce API calls

## Bridge Testing

### HyperCore ↔ HyperEVM Bridge

Test token transfers between Core and EVM:

```bash
# Bridge tokens from Core to EVM
pnpm exec tsx apps/cli/src/bridge-canary.ts --dir=core2evm --sym=KHYPE --amt=0.1

# Bridge tokens from EVM to Core
pnpm exec tsx apps/cli/src/bridge-canary.ts --dir=evm2core --sym=KHYPE --amt=0.1

# Bridge with explicit EVM token address (for EVM→Core)
pnpm exec tsx apps/cli/src/bridge-canary.ts --dir=evm2core --evmToken=0x... --amt=0.1
```

**Bridge Implementation Details:**
- **Core→EVM**: Uses `spotSend` or `usdSend` (for USD-like tokens) to send tokens to Core system addresses. Recipient on EVM is the same EOA address.
- **EVM→Core**: Uses direct `ERC20.transfer` to Core system addresses (computed from token index). Tokens must exist on Core.
- **Verification**: Core→EVM transfers are verified using:
  1. Transaction receipt (if `txHash` provided by SDK)
  2. Balance hysteresis (2 consecutive reads confirming stable increase)
  3. Event log scanning with retrospective transaction hash extraction
- **System Addresses**: Computed deterministically from token index (big-endian), with HYPE exception at `0x2222...2222`.
- **Event Detection**: Uses `eth_getLogs` to query Transfer events and extract transaction hashes for bridge transactions.

## Atomic DEX↔DEX Arbitrage

### SimpleArbitrage Contract

Default deployment: `0xAf303781CE772F60e6DFDdBEd59b48f321B216E7` (HyperEVM)

**Note:** Contract address can be overridden via `ARB_CONTRACT` environment variable. All CLI tools use `getArbContractAddress()` which checks the env var first, then falls back to the default.

### Contract Setup

After deployment, the contract is automatically configured with:
- ✅ All known routers whitelisted (12 routers)
- ✅ Owner set to deployer address
- ✅ Executor whitelist disabled (anyone can execute)
- ✅ Contract unpaused (ready to use)

**One-time setup: Approve tokens for routers**

The contract needs infinite ERC20 approvals from itself to all routers. This is a one-time operation per token:

```bash
# Dry-run to see what will be approved
npx tsx apps/cli/src/approve-all.ts --dry-run

# Execute approvals (chunked to avoid gas limit)
# Default: 5 tokens × 6 routers per transaction
npx tsx apps/cli/src/approve-all.ts --run

# Custom chunk sizes (if hitting gas limits)
npx tsx apps/cli/src/approve-all.ts --run --tokenChunk=3 --routerChunk=4
```

**Verify setup:**

```bash
# Check if contract is paused
npx tsx apps/cli/src/arb-contract.ts --action=stats

# Check router whitelist status
npx tsx apps/cli/src/arb-whitelist.ts --action=list

# Check token approvals (for a specific token/router pair)
npx tsx apps/cli/src/arb-contract.ts --action=allowance --token=0x5555555555555555555555555555555555555555 --router=0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D
```

The `SimpleArbitrage` contract enables atomic 2-leg arbitrage across any whitelisted DEX routers. Both swaps execute in a single transaction - either both succeed or both revert.

**Key Features:**
- **Atomic execution**: All-or-nothing, eliminates partial fill risk
- **Router whitelist**: Only pre-approved routers can be called
- **Executor whitelist**: Only authorized addresses can execute
- **Emergency controls**: Pause/unpause, emergency withdrawal
- **Flexible input**: Use contract balance or pull from caller
- **Profit validation**: Optional `minProfit` enforcement
- **Testing mode**: `allowLoss=true` for test trades
- **Deadline protection**: Transactions expire after deadline

### CLI Tools

**Execute 2-leg arbitrage:**
```bash
npx tsx apps/cli/src/arb-execute.ts \
  --pool1=0x... --pool2=0x... \
  --tokenIn=0x... --tokenMid=0x... \
  --amountIn=0.1 --minProfit=0 \
  --useContractBalance=true --allowLoss=true
```

**Manage contract:**
```bash
# Check contract balance
npx tsx apps/cli/src/arb-contract.ts --action=balance --token=0x...

# Fund contract
npx tsx apps/cli/src/arb-contract.ts --action=fund --token=0x... --amount=1.0

# Withdraw funds
npx tsx apps/cli/src/arb-contract.ts --action=withdraw --token=0x... --amount=1.0

# Approve tokens for routers
npx tsx apps/cli/src/arb-contract.ts --action=approve --token=0x...

# Wrap/unwrap HYPE
npx tsx apps/cli/src/arb-contract.ts --action=wrap --amount=1.0
npx tsx apps/cli/src/arb-contract.ts --action=unwrap --amount=1.0
```

### Performance Optimizations

The arbitrage execution pipeline uses aggressive caching to minimize latency:

| Cache | Purpose | Savings |
|-------|---------|---------|
| Token metadata | symbol, decimals | ~300ms/token |
| Pool metadata | token0, token1, fee | ~600ms/pool |
| Profile lock | pool→DEX mapping | ~2s/pool |
| Router whitelist | whitelisted routers | ~300ms |
| Contract approvals | infinite approvals | ~500ms |

**Typical execution times (with warm cache):**
```
tokenInfo           0ms  [CACHED]
poolClassification  0ms  [CACHED]
routerCheck         0ms  [CACHED]
approvalCheck       0ms  [CACHED]
quote             250ms  (required for accurate arb)
encodeSwaps         2ms
txSend           1.5s   (network + mempool)
confirmation     1.0s   (HyperEVM block time)
─────────────────────
TOTAL           ~2.7s
```

### Daemon (Hot WS Connection)

The daemon maintains a persistent WebSocket connection for faster transaction confirmation:

```bash
# Start daemon
cd apps/daemon && npx tsx src/index.ts
```

The CLI automatically uses the daemon for confirmation when available, reducing confirmation latency by ~200-300ms compared to HTTP polling.

## Extension Points

Future enhancements:
- Multi-hop path routing (EVM)
- Gas optimization strategies
- MEV protection
- Advanced slippage protection
- Cross-chain arbitrage (Core ↔ EVM)
- Codehash fingerprint population for faster classification
- Flash loan integration for capital-efficient arbitrage
- Arbitrage scanner/detector layer
