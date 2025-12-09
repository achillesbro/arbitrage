# @arb/hypercore

Hyperliquid Core (HyperCore) integration for spot trading, balances, market data, and bridging.

## Overview

This package provides services for interacting with Hyperliquid Core's spot trading infrastructure:
- **Token Registry**: Load and query spot token metadata and trading pairs
- **Balances**: Fetch user token balances with proper decimal handling
- **Market Data**: Get best bid/ask prices from L2 order book (with REST fallback)
- **Orders**: Place, cancel, and monitor limit orders (IOC/GTC)
- **Bridge**: Transfer tokens from Core to EVM

## Key Concepts

### Asset IDs

Hyperliquid uses different asset ID schemes for different asset types:

- **Spot pairs**: `assetId = 10000 + pairIndex`
  - Example: Pair index 107 → assetId 10107
  - Pair index comes from the `universe` array in `spotMeta` response

- **Perpetuals**: Use the index directly from the `meta.universe` array

- **Builder-deployed perps**: `100000 + perp_dex_index * 10000 + index_in_meta`

### Pair Identification

Pairs can be identified in two ways:

1. **Explicit names**: `"PURR/USDC"` - direct mapping
2. **Index names**: `"@107"` - reconstructed from token metadata
   - Registry reconstructs to `BASE/QUOTE` using token symbols
   - Example: `@107` with tokens `[150, 0]` → `HYPE/USDC` if token 150 = "HYPE" and token 0 = "USDC"

### Price and Size Formatting

Hyperliquid enforces strict formatting rules:

- **Price**: 
  - Maximum 5 significant figures
  - Maximum `(8 - szDecimals)` decimal places for spot
  - Example: For token with `szDecimals: 2`, max price decimals = 6

- **Size**: 
  - Must respect `szDecimals` of the base token
  - Example: HYPE has `szDecimals: 2`, so size must be rounded to 2 decimals

The `formatPrice()` and `formatSize()` utilities in `utils.ts` handle this automatically.

### Token Metadata

Tokens in the `tokens` array have:
- `index`: Token index (0, 1, 2, ...) - used as token ID
- `name`: Token symbol (e.g., "HYPE", "USDC")
- `szDecimals`: Size decimals for order formatting
- `weiDecimals`: Wei decimals (internal)
- `tokenId`: Onchain token identifier (hex)
- `evmContract`: EVM contract address if bridged

## API Endpoints

### Info Endpoints

- `spotMeta`: Returns `{ tokens: [...], universe: [...] }`
- `spotClearinghouseState`: Returns `{ balances: [...] }`
- `l2Book`: Returns `{ coin: "@107", levels: [[bids...], [asks...]] }`
- `allMids`: Returns `{ "@107": "27.915", ... }` (fallback for market data)

### Exchange Endpoints

- Order placement: `POST /exchange` with `{ action: { type: "order", orders: [...] }, nonce, signature }`
- Order cancellation: `POST /exchange` with `{ action: { type: "cancel", cancels: [...] }, ... }`
- Spot send: `POST /exchange` with `{ action: { type: "spotSend", ... }, ... }`

## Usage

### Basic Setup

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
console.log(`Pair assetId: ${pair.assetId}`); // 10107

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

### RouterProfile Integration

Use the adapter for cleaner integration:

```typescript
import { createHyperCoreBindings } from "@amm-arb-bot/core";

const { marketApi, execApi, bridgeApi } = createHyperCoreBindings("0x...", "mainnet");

// Get quotes
const quote = await marketApi.bestBidAsk("HYPE", "USDC");

// Place order
const order = await execApi.placeIOC({
  baseSym: "HYPE",
  quoteSym: "USDC",
  side: "buy",
  limitPx: 27.92,
  sz: 0.36
});

// Bridge
const bridge = await bridgeApi.coreToEvm({
  tokenSym: "HYPE",
  amount: 10.0,
  evmRecipient: "0x..."
});
```

## CLI Canary

Test the integration:

```bash
# Buy HYPE with 10 USDC
pnpm --filter @amm-arb-bot/cli core:canary \
  --base=HYPE --quote=USDC --side=buy --quoteAmount=10 --tif=IOC

# Sell HYPE for 10 USDC
pnpm --filter @amm-arb-bot/cli core:canary \
  --base=HYPE --quote=USDC --side=sell --quoteAmount=10 --tif=IOC

# Manual price/size
pnpm --filter @amm-arb-bot/cli core:canary \
  --base=HYPE --quote=USDC --side=buy --px=27.92 --sz=0.36 --tif=IOC
```

## Error Handling

Orders return structured errors:
- `"Order must have minimum value of $10."` - Order too small
- `"Order price too far from oracle"` - Price validation failed
- `"Insufficient spot balance"` - Not enough balance
- `"Order could not immediately match"` - IOC order didn't fill (no liquidity)

The `PlaceResult` type includes `{ ok: boolean, orderId?: string, err?: string }` for error handling.

## Rate Limits

All HTTP requests include automatic retry with exponential backoff:
- Retries on 429 (rate limit) and 5xx errors
- Delay: 100ms → 200ms → 400ms → 800ms (max)
- Maximum 3 attempts

## Testing

```bash
# Run unit tests
pnpm --filter @arb/hypercore test

# Run canary test
pnpm --filter @amm-arb-bot/cli core:canary --base=HYPE --quote=USDC --side=buy --quoteAmount=10
```

## Notes

- Minimum order size: 10 USD (or 10 quote token units)
- Same private key works for both Core and EVM (same address derivation)
- Pair indices are zero-based in the `universe` array
- Market data is cached for 1-2 seconds to reduce API calls
