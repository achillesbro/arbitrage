# KNTQ Arbitrage End-to-End Guide

## Overview
This guide covers the tools and codebase components needed to execute KNTQ arbitrage through the smart contract.

---

## 1. QUOTE & PRICE TOOLS

### A. On-Chain Quoters (Recommended for Accuracy)

#### **QuoterV2 (Struct-based)**
- **Location**: `packages/core/src/dex/adapters/univ3.ts`
- **Function**: `quote()` method in adapters
- **Usage**: Best for UniV3 pools (PRJX, Hybra CL V3/V4)
- **ABI**: `IUniswapV3QuoterV2.json`
- **Method**: `quoteExactInputSingle(params: {tokenIn, tokenOut, fee, amountIn, sqrtPriceLimitX96})`

#### **QuoterV1 (Flat args)**
- **Location**: `packages/core/src/quoter.ts`
- **Function**: `quoteExactInputSingle()`
- **Usage**: Fallback for V2 quoter failures
- **ABI**: `IUniswapV3Quoter.json`
- **Method**: `quoteExactInputSingle(tokenIn, tokenOut, fee, amountIn, sqrtPriceLimitX96)`

#### **Algebra Quoters (Nest Exchange)**
- **Location**: `packages/core/src/dex/adapters/algebra.ts`
- **Function**: `quote()` method
- **Usage**: For Nest Exchange pools
- **QuoterV2**: Struct-based with `deployer` parameter
- **QuoterV1**: Flat args fallback
- **ABI**: `IAlgebraQuoterV2.json`, `IAlgebraQuoter.json`

#### **Direct Quoter Function**
- **Location**: `apps/cli/src/arb-execute.ts:543-686`
- **Function**: `quoteSwap(publicClient, poolInfo, tokenIn, tokenOut, amountIn)`
- **Features**:
  - Auto-detects quoter type from pool profile
  - Tries V2 → V1 fallback
  - Handles Algebra-specific parameters (deployer)
  - Returns `amountOut: bigint`

### B. Spot Price Calculation (Local, No RPC Calls)

#### **V3 Spot Price (UniV3 pools)**
- **Location**: `packages/core/src/dex/adapters/univ3.ts:241-299`
- **Function**: Spot fallback in `quote()` method
- **Method**: Reads `slot0()` → extracts `sqrtPriceX96` → calculates price
- **Formula**:
  ```typescript
  // zeroForOne (token0 → token1)
  amountOut = (amountIn * sqrtPriceX96²) / (Q96²)
  
  // oneForZero (token1 → token0)
  amountOut = (amountIn * Q96²) / sqrtPriceX96²
  ```
- **Haircut**: 150 bps (1.5%) by default, +50 bps for dynamic-fee pools (Ramses)
- **Usage**: Fast, but less accurate than quoter (no price impact)

#### **Algebra Spot Price (Nest Exchange)**
- **Location**: `packages/core/src/dex/algebraSpot.ts:192-204`
- **Function**: `algebraSpotOut(amountIn, sqrtPriceX96, zeroForOne)`
- **Method**: Reads `globalState()` → extracts `sqrtPriceX96` → calculates
- **Haircut**: 8000 ppm (0.8%) by default
- **State Cache**: 2s TTL, rate-limited (max 4 concurrent, 150ms min delay)

#### **V2 Spot Price (UniV2 pools)**
- **Location**: `apps/cli/src/scan-arb-v1.ts:302-338`
- **Function**: `calculateSpotPrice(state: PoolState)`
- **Method**: Uses reserves: `amountOut = (amountIn * reserve1) / reserve0` (with fee)
- **Formula**: `(amountIn * 997 * reserve1) / (reserve0 * 1000 + amountIn * 997)`

### C. Router Simulation (Most Accurate, but Slower)

#### **Router Call Simulation**
- **Location**: `packages/core/src/dex/adapters/univ3.ts:195-238`
- **Method**: Encodes swap calldata → `publicClient.call()` → decodes return value
- **Advantage**: Accounts for price impact, tick crossing, fees
- **Disadvantage**: Requires RPC call, slower than spot
- **Usage**: Best for final verification before execution

---

## 2. ARBITRAGE DETECTION

### A. Scanner V1 (Shell Candidates)
- **File**: `apps/cli/src/scan-arb-v1.ts`
- **Purpose**: Scans pools, computes edge hints, outputs shell candidates
- **Features**:
  - Loads discovered pools from `.cache/discovered-pools.json`
  - Classifies pools (family, variant)
  - Reads on-chain state (reserves/spot prices)
  - Computes spot prices for all pools
  - Finds best buy/sell pools per pair
  - Calculates edge in bps: `(sellRate * buyRate - 1) * 10000`
  - Filters by `minEdgeBps` (default: 3 bps)
  - Outputs: `ArbCandidateV1Shell[]` (no quoting/encoding)

**Key Functions**:
- `calculateSpotPrice(state)`: Computes spot price from pool state
- `classifyPool()`: Determines pool family/variant
- Edge calculation: `edgeBps = (sellPool.rateXToWhype * buyPool.rateWhypeToX - 1) * 10000`

**Usage**:
```bash
tsx apps/cli/src/scan-arb-v1.ts --limit=50 --minEdgeBps=3
```

### B. KNTQ Arbitrage Detection (Implemented)
- **Location**: `apps/cli/src/kntq-arb-runner.ts`
- **Target Pools**: 8 KNTQ pools (defined in `apps/cli/src/config/kntqPools.ts`)
- **Architecture**: 
  1. **BlockClock**: Provides real-time block ticks (WS newHeads → HTTP polling fallback)
  2. **PoolStateStore**: Maintains pool state via WS log subscriptions + periodic refreshes
  3. **ArbDetector**: Screens pairs, confirms with on-chain quoters, executes transactions
- **Detection Flow**:
  1. Local spot quotes for all pool pairs (fast, no RPC)
  2. Multi-size screening (default: 1, 10, 100 KNTQ)
  3. On-chain quoter confirmation for top candidates
  4. Execution via `SimpleArbitrage` contract
- **Usage**: `pnpm run kntq:arb` (dry-run) or `pnpm run kntq:arb --apply` (real execution)

---

## 3. SWAP ENCODING

### A. Core Encoding Functions
- **File**: `packages/core/src/arb/encodeArbSwap.ts`
- **Main Function**: `encodeSwapForRouter(router, params)`
- **Router Types**:
  - `v3_tuple`: SwapRouter (PRJX, Hybra CL V3, UltraSolid V3)
  - `v3_flat`: Router01 (HyperSwap V3)
  - `v2`: Router02 (UniV2)
  - `algebra`: Algebra router (Nest Exchange)
  - `solidly`: Solidly router (Hybra Solidly)

### B. Encoding Functions by Type

#### **UniV3 (Tuple) - PRJX, Hybra CL V3**
- **Function**: `encodeV3SwapTuple(params: V3SwapParams)`
- **ABI**: `V3_SWAP_ROUTER_ABI` (exactInputSingle with tuple)
- **Params**:
  ```typescript
  {
    tokenIn: Address,
    tokenOut: Address,
    fee: number,              // 10000 for PRJX, varies for Hybra
    recipient: Address,        // Arb contract address
    deadline: bigint,
    amountIn: bigint,
    amountOutMinimum: bigint,  // 0 (contract verifies profit)
    sqrtPriceLimitX96: bigint  // 0 (no limit)
  }
  ```

#### **UniV3 (Flat) - HyperSwap V3**
- **Function**: `encodeV3SwapFlat(params: V3SwapParams)`
- **ABI**: `V3_ROUTER01_ABI` (flat parameters)
- **Same params as tuple, but flat args**

#### **Algebra - Nest Exchange**
- **Function**: `encodeAlgebraSwap(params: AlgebraSwapParams)`
- **ABI**: `ALGEBRA_SWAP_ABI`
- **Params**:
  ```typescript
  {
    tokenIn: Address,
    tokenOut: Address,
    deployer: Address,         // 0x3842CE04380B8655A3A47Ed87eA0D311ADCa161F (Nest)
    recipient: Address,
    deadline: bigint,
    amountIn: bigint,
    amountOutMinimum: bigint,
    sqrtPriceLimitX96: bigint   // 0
  }
  ```

#### **UniV2 - Legacy pools**
- **Function**: `encodeV2Swap(params: V2SwapParams)`
- **ABI**: `IUniswapV2Router02`
- **Params**:
  ```typescript
  {
    tokenIn: Address,
    tokenOut: Address,
    recipient: Address,
    amountIn: bigint,
    amountOutMin: bigint,
    deadline: bigint
  }
  ```

### C. Helper Function in arb-execute.ts
- **File**: `apps/cli/src/arb-execute.ts:329-400`
- **Function**: `encodeSwap(poolInfo, tokenIn, tokenOut, amountIn, recipient)`
- **Features**:
  - Auto-detects router type from `poolInfo.routerType`
  - Gets fee from `poolInfo.fee`
  - Handles Algebra deployer from profile
  - Returns encoded calldata: `0x${string}`

---

## 4. EXECUTION

### A. Smart Contract
- **File**: `contracts-foundry/src/SimpleArbitrage.sol`
- **Main Function**: `executeArbitrageWithTransfer()`
- **Signature**:
  ```solidity
  function executeArbitrageWithTransfer(
      address profitToken,
      uint256 minProfit,
      bool allowLoss,
      uint256 deadline,
      address tokenIn,
      uint256 amountIn,
      address router1,
      bytes calldata swapData1,
      address router2,
      bytes calldata swapData2
  ) external returns (int256 profit)
  ```

**Flow**:
1. Transfers `amountIn` of `tokenIn` from caller to contract
2. Validates routers are whitelisted
3. Records balance before swaps
4. Executes swap1 (tokenIn → tokenMid)
5. Executes swap2 (tokenMid → tokenOut)
6. Calculates profit: `balanceAfter - balanceBefore`
7. Reverts if `profit < minProfit` (unless `allowLoss=true`)
8. Returns profit

### B. Execution Script
- **File**: `apps/cli/src/arb-execute.ts`
- **Main Function**: `main()`
- **Features**:
  - Classifies pools
  - Gets pool info (router, fee, tokens)
  - Quotes both swaps
  - Calculates profit
  - Encodes swap calldata
  - Calls contract
  - Verifies execution

**Key Functions**:
- `getPoolInfo()`: Gets router, fee, tokens from pool
- `quoteSwap()`: Gets quote from quoter
- `encodeSwap()`: Encodes swap calldata
- `main()`: Orchestrates execution

**Usage**:
```bash
tsx apps/cli/src/arb-execute.ts \
  --pool1=0x... \
  --pool2=0x... \
  --tokenIn=0x... \
  --amountIn=1000000000000000000 \
  --minProfit=10000000000000000
```

---

## 5. VERIFICATION & VALIDATION

### A. Pre-Execution Checks
- **Router Whitelist**: `apps/cli/src/arb-whitelist.ts`
  - Checks: `arbContract.isRouterAllowed(router)`
  - Updates whitelist if needed
- **Pool Classification**: `packages/core/src/classifier/index.ts`
  - Verifies pool family/variant
  - Caches results in `data/poolTraits.json`
- **Token Approval**: `apps/cli/src/preapprove.ts`
  - Approves tokens for routers
  - Caches approvals in `data/approvalCache.json`

### B. Post-Execution Verification
- **Contract Function**: Returns `profit` (int256)
  - Positive = profit
  - Negative = loss (only if `allowLoss=true`)
- **Balance Check**: Contract records `balanceBefore` and `balanceAfter`
- **Event Logs**: `ArbitrageExecuted` event with profit details

### C. Pool State Validation
- **Liquidity Check**: `packages/core/src/poolChecks.ts`
  - Function: `checkPool()`
  - Validates pool exists, has liquidity, correct tokens/fee

---

## 6. KEY FILES SUMMARY

### Core Libraries (`packages/core/src/`)

| File | Purpose |
|------|---------|
| `dex/registry.ts` | DEX profiles, router addresses, quoter addresses |
| `dex/adapters/univ3.ts` | UniV3 quoting & encoding |
| `dex/adapters/algebra.ts` | Algebra quoting & encoding |
| `dex/adapters/univ2.ts` | UniV2 quoting & encoding |
| `dex/algebraSpot.ts` | Algebra spot price calculation |
| `arb/encodeArbSwap.ts` | Swap calldata encoding for all router types |
| `arb/arbDetector.ts` | KNTQ arbitrage detection & execution engine |
| `arb/localQuote.ts` | Local spot quote functions for fast screening |
| `evm/blockClock.ts` | Real-time block tick provider (WS/HTTP) |
| `evm/poolStateStore.ts` | Event-driven pool state management |
| `evm/wsRpcClient.ts` | Shared WebSocket JSON-RPC client |
| `classifier/index.ts` | Pool classification (family, variant) |
| `quoter.ts` | Generic quoter utilities |

### CLI Scripts (`apps/cli/src/`)

| File | Purpose |
|------|---------|
| `kntq-arb-runner.ts` | **KNTQ arbitrage detection & execution (real-time)** |
| `scan-arb-v1.ts` | Generic arbitrage detection (spot prices, edge calculation) |
| `arb-execute.ts` | End-to-end execution (quote, encode, execute) |
| `arb-whitelist.ts` | Router whitelist management |
| `preapprove.ts` | Token approval management |
| `classify-canary.ts` | Pool classification tool |
| `blockclock-canary.ts` | BlockClock testing |
| `poolstate-canary.ts` | PoolStateStore testing |

### Smart Contract (`contracts-foundry/src/`)

| File | Purpose |
|------|---------|
| `SimpleArbitrage.sol` | Atomic arbitrage execution contract |

### Data Files (`data/`, `.cache/`)

| File | Purpose |
|------|---------|
| `.cache/kntq-pools.json` | KNTQ pool list (filtered) |
| `.cache/discovered-pools.json` | All discovered pools |
| `data/poolTraits.json` | Cached pool classifications |
| `data/poolMetadata.json` | Cached pool metadata (tokens, fee) |
| `data/profileLocks.json` | Locked profiles per pool |
| `data/routerWhitelist.json` | Cached router whitelist status |
| `data/approvalCache.json` | Cached token approvals |

---

## 7. END-TO-END FLOW FOR KNTQ ARBITRAGE

### Step 1: Detection
```typescript
// Load KNTQ pools
const pools = loadKntqPools(); // From .cache/kntq-pools.json

// For each pool pair:
for (const poolA of pools) {
  for (const poolB of pools) {
    if (poolA === poolB) continue;
    
    // Quote Pool A: KNTQ → Token
    const quoteA = await quoteSwap(client, poolA, KNTQ, TOKEN, amountIn);
    
    // Quote Pool B: Token → KNTQ
    const quoteB = await quoteSwap(client, poolB, TOKEN, quoteA.amountOut, quoteA.amountOut);
    
    // Calculate edge
    const profit = quoteB.amountOut - amountIn;
    const edgeBps = (profit * 10000n) / amountIn;
    
    if (edgeBps > minEdgeBps) {
      // Opportunity found!
    }
  }
}
```

### Step 2: Encoding
```typescript
// Get pool info
const poolInfoA = await getPoolInfo(client, poolA, rpc);
const poolInfoB = await getPoolInfo(client, poolB, rpc);

// Encode swap 1: KNTQ → Token
const swapData1 = encodeSwap(
  poolInfoA,
  KNTQ,
  TOKEN,
  amountIn,
  arbContractAddress
);

// Encode swap 2: Token → KNTQ
const swapData2 = encodeSwap(
  poolInfoB,
  TOKEN,
  KNTQ,
  quoteA.amountOut, // Use quoted amount
  arbContractAddress
);
```

### Step 3: Execution
```typescript
// Call contract
const tx = await walletClient.writeContract({
  address: arbContractAddress,
  abi: SimpleArbitrageABI,
  functionName: 'executeArbitrageWithTransfer',
  args: [
    KNTQ,                    // profitToken
    minProfit,               // minProfit (wei)
    false,                   // allowLoss
    deadline,                // deadline
    KNTQ,                    // tokenIn
    amountIn,                // amountIn
    poolInfoA.router,        // router1
    swapData1,               // swapData1
    poolInfoB.router,        // router2
    swapData2                // swapData2
  ]
});

// Wait for confirmation
const receipt = await publicClient.waitForTransactionReceipt({ hash: tx });
```

### Step 4: Verification
```typescript
// Check transaction status
if (receipt.status === 'success') {
  // Parse events to get profit
  const profit = parseProfitFromEvents(receipt);
  console.log(`Profit: ${profit} KNTQ`);
} else {
  console.error('Transaction failed');
}
```

---

## 8. QUOTE TOOLS COMPARISON

| Method | Speed | Accuracy | Price Impact | Use Case |
|--------|-------|----------|--------------|----------|
| **QuoterV2** | Medium | High | Yes | Final verification |
| **QuoterV1** | Medium | High | Yes | Fallback |
| **Router Sim** | Slow | Highest | Yes | Pre-execution check |
| **Spot Price** | Fast | Medium | No | Initial screening |
| **Algebra Spot** | Fast | Medium | No | Nest pools screening |

**Recommendation**:
- **Detection**: Use spot prices for fast screening
- **Verification**: Use QuoterV2 for accurate quotes
- **Pre-execution**: Use router simulation for final check

---

## 9. KNTQ ARBITRAGE SYSTEM (IMPLEMENTED)

A complete real-time arbitrage detection and execution system for KNTQ token has been implemented.

### Components

1. **BlockClock** (`packages/core/src/evm/blockClock.ts`): Real-time block tick provider with WS/HTTP fallback
2. **PoolStateStore** (`packages/core/src/evm/poolStateStore.ts`): Event-driven pool state management for 8 KNTQ pools
3. **ArbDetector** (`packages/core/src/arb/arbDetector.ts`): Detection, confirmation, and execution engine

### Features

- ✅ **KNTQ-specific scanner**: Focuses on 8 static KNTQ pools (`apps/cli/src/config/kntqPools.ts`)
- ✅ **Quote aggregator**: Screens all pool pairs simultaneously using local spot quotes
- ✅ **Profit calculator**: Accounts for gas costs, slippage, fees with configurable buffers
- ✅ **Multi-size screening**: Evaluates multiple trade sizes (default: 1, 10, 100 KNTQ) and picks best
- ✅ **Real-time monitoring**: Event-driven updates via BlockClock ticks and WS log subscriptions
- ✅ **Two-stage detection**: Fast local screening → On-chain quoter confirmation → Execution
- ✅ **Dry-run mode**: Safe testing by default (requires `--apply` flag for real execution)

### Usage

**Dry-run mode (default - no execution):**
```bash
pnpm run kntq:arb
```

**Real execution (requires PRIVATE_KEY env var):**
```bash
pnpm run kntq:arb --apply
```

### Configuration

Environment variables:
- `ALCHEMY_HYPEREVM_WS` or `HEVM_WS_URL`: WebSocket RPC URL (required)
- `ALCHEMY_HYPEREVM_HTTP` or `HYPEREVM_RPC_URL`: HTTP RPC URL (required)
- `PRIVATE_KEY`: Wallet private key (required only with `--apply`)
- `ARB_CONTRACT`: Arbitrage contract address (default: `0x5f46e958d073DDC0A426A65F4D8a0ee880E05bc7`)
- `AMOUNT_IN`: Legacy amount in KNTQ (default: `1.0`)
- `SIZES`: Comma-separated sizes in KNTQ units, e.g., `"1,10,100"` (default: `1,10,100`)
- `MIN_EDGE_BPS_SCREEN`: Minimum edge in basis points for screening (default: `5`)
- `MIN_EDGE_BPS_CONFIRM`: Minimum edge in basis points for confirmation (default: `10`)
- `REFRESH_EVERY_BLOCKS`: Pool state refresh interval (default: `20`)

### Runner Script

- **Location**: `apps/cli/src/kntq-arb-runner.ts`
- **Entry point**: `pnpm run kntq:arb` (from repository root)

The system continuously monitors pools, screens for opportunities, confirms with on-chain quoters, and executes via the `SimpleArbitrage` contract.

