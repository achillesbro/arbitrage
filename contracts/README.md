# SimpleArbitrage Contract

Atomic two-leg arbitrage contract for HyperEVM.

## Features

- ✅ Atomic execution (all-or-nothing)
- ✅ Profit verification before completion
- ✅ Router whitelist for security
- ✅ Supports UniV2, UniV3, Solidly, Algebra
- ✅ Emergency withdrawal
- ✅ Gas-efficient custom errors
- ✅ Prepared for flash loan integration

## Deployment

### Using Foundry

```bash
# Install dependencies
forge install OpenZeppelin/openzeppelin-contracts

# Compile
forge build

# Deploy (replace with your RPC and private key)
forge create contracts/SimpleArbitrage.sol:SimpleArbitrage \
  --rpc-url https://rpc.hyperliquid.xyz/evm \
  --private-key $PRIVATE_KEY \
  --constructor-args $OWNER_ADDRESS
```

### Using Hardhat

```bash
npx hardhat compile
npx hardhat run scripts/deploy.ts --network hyperevm
```

## Post-Deployment Setup

1. **Whitelist routers:**
```typescript
await arb.setRoutersAllowed([
  "0x4E2960a8cd19B467b82d26D83fAcb0fAE26b094D", // HyperSwap V3
  "0x4e73E421480a7E0C24fB3c11019254edE194f736", // Kittenswap Algebra
  "0x7DB3D09fF3B398A771d0e2cdE8ac612941C9E801", // Hybra CL V3
  "0xbEc2Bf10B7172C8E5621569bD285E9adB1806426", // Hybra CL V4
  "0xA09C58F1EDdDEB568A1ed034a6901Ff2564Cf6E6", // UltraSolid V3
  "0xaF9C7c48e8489F640c6694037bA24846a1fEC60e", // UltraSolid V2
  "0x76D91074B46fF76E04FE59a90526a40009943fd2", // Ramses V3
  "0x0d76Fcf33C6EDeD05696549757d136788C98CC9D", // Hybra Solidly
  "0xb4a9C4e6Ea8E2191d2FA5B380452a634Fb21240A", // HyperSwap V2
]);
```

2. **Approve tokens for routers:**
```typescript
const tokens = [USDC, WETH, HYPE, ...];
const routers = [...]; // same as above
await arb.batchApprove(tokens, routers);
```

## Usage

### Execute Arbitrage (with token transfer)

```typescript
import { encodeV3Swap, encodeV2Swap } from './helpers/encodeSwap';

// 1. Approve contract to spend your tokens
await tokenIn.approve(arbContract.address, amountIn);

// 2. Encode swap calldata
const swap1Data = encodeV3Swap({
  router: hyperswapRouter,
  tokenIn: USDC,
  tokenOut: WETH,
  fee: 3000,
  recipient: arbContract.address, // Important: contract receives tokens
  amountIn: parseUnits("100", 6),
  amountOutMinimum: 0, // Set appropriate slippage
  sqrtPriceLimitX96: 0,
});

const swap2Data = encodeV3Swap({
  router: kittenswapRouter,
  tokenIn: WETH,
  tokenOut: USDC,
  fee: 3000,
  recipient: arbContract.address,
  amountIn: 0, // Will use all WETH received
  amountOutMinimum: 0,
  sqrtPriceLimitX96: 0,
});

// 3. Execute arbitrage
const tx = await arb.executeArbitrageWithTransfer(
  USDC,                    // inputToken
  parseUnits("100", 6),    // inputAmount
  USDC,                    // profitToken (circular arb)
  parseUnits("0.5", 6),    // minProfit (0.5 USDC)
  hyperswapRouter,         // router1
  swap1Data,               // swapData1
  kittenswapRouter,        // router2
  swap2Data                // swapData2
);
```

## Gas Estimates

| Operation | Gas |
|-----------|-----|
| executeArbitrage (2 V3 swaps) | ~300-400k |
| executeArbitrageWithTransfer | ~350-450k |
| batchApprove (5 tokens × 5 routers) | ~500k |

At 0.1 gwei on HyperEVM: **~$0.0003-0.0005 per arb**

## Security

- **Router whitelist:** Only pre-approved routers can be called
- **Profit verification:** Transaction reverts if profit < minProfit
- **Reentrancy guard:** Prevents reentrancy attacks
- **Owner controls:** Emergency withdraw, whitelist management

## Future: Flash Loans

The contract is structured to easily add Hyperlend flash loan support:

```solidity
// 1. Implement IFlashLoanSimpleReceiver
// 2. Add executeFlashArbitrage() entry point
// 3. Handle callback in executeOperation()
```

Flash loan fee: **0.04%** (Hyperlend)

