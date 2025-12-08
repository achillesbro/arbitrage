# Arbitrage Bot - Minimal V3 Scaffold

Minimal monorepo for V3 HyperSwap arbitrage using RouterProfile pattern.

## Structure

```
arbitrage/
├── packages/core/       # Shared logic (RouterProfile, encoding, clients)
└── apps/cli/           # CLI canary test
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

## Run Canary Test

Test USDC→WHYPE swap on HyperSwap V3:

```bash
pnpm canary
```

The canary:
1. Resolves factory from pool address
2. Gets RouterProfile for factory
3. Builds identical calldata for simulate + execute
4. Ensures token approval
5. Simulates the swap
6. Executes the swap

## Environment Variables

- `HYPEREVM_RPC_URL` - HyperEVM RPC endpoint
- `PRIVATE_KEY` - EOA private key (0x prefixed)
- `CHAIN_ID` - Chain ID (default: 999)
- `WALLET_ADDRESS` - Your wallet address
- `TEST_POOL` - Pool address (optional, defaults to USDC/WHYPE pool)
- `TEST_TOKEN_IN` - Token in address (optional)
- `TEST_TOKEN_OUT` - Token out address (optional)

## Architecture

### RouterProfile Pattern

The RouterProfile maps factories to routers with encoding rules:

- `routerKind`: Determines encoding strategy (univ3_router01, univ3, v2, algebra)
- `selectorOverride`: Custom function selector
- `paramOrder`: Param encoding order (router01 vs standard)
- `spender`: Who to approve (router, permit2, both)

### Calldata Consistency

Same calldata builder used for simulate + execute to prevent discrepancies.

## Extension Points

Ready to add:
- Router02 support (0x04e45aaf selector)
- Multicall02 wrapper
- V2 encoding (0x38ed1739)
- Algebra encoding
- Quote/minOut logic
- Bytecode hash verification

