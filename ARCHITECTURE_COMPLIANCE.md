# Architecture Contract Compliance Check

## ✅ CORRECT IMPLEMENTATIONS

### 1. Scanner Uses Phase 2 (Adapter Parity)
- **Location**: `apps/cli/src/scan-arb-v2.ts:953-966`
- **Status**: ✅ Uses `buildSwapCallFromProfile()` which calls adapter layer
- **Evidence**: `USE_ADAPTER_ENCODING=true` (default), calls `adapter.encodeSwap()`

### 2. Step Targets Are Routers (Not Pools)
- **Location**: `packages/core/src/exec/buildAdapterStep.ts:42-46`
- **Status**: ✅ Adapters return `{ to: router }` or `{ to: executionRouter }`
- **Evidence**: 
  - V2: Returns `executionRouter` for multicall, `router` otherwise
  - V3: Returns `router` from profile
  - Algebra: Returns `cfg.router`
  - Candidate JSON shows router addresses (verified against registry)

### 3. Recipients Are ARB_CONTRACT
- **Location**: `apps/cli/src/scan-arb-v2.ts:960`
- **Status**: ✅ All swap steps use `recipient: arbContract`
- **Evidence**: `buildSwapCallFromProfile({ recipient: arbContract, ... })`

### 4. Token Flow Logic
- **Location**: `apps/cli/src/scan-arb-v2.ts:971-1089`
- **Status**: ✅ Correct flow:
  - Funding: WHYPE -> tokenIn (if needed)
  - Leg1: tokenIn -> tokenMid
  - Leg2: tokenMid -> tokenOut (uses `leg1MinOut` as input)
  - Settlement: tokenOut -> WHYPE (if needed)

### 5. Profit Denominated in HYPE Wei
- **Location**: `apps/cli/src/scan-arb-v2.ts:1091-1095`
- **Status**: ✅ `minHypeProfit` computed using `usdToTokenAmount(..., 18)` (HYPE decimals)

### 6. Deadline Handling
- **Location**: `apps/cli/src/scan-arb-v2.ts:932`
- **Status**: ✅ `deadline = now + SCANNER_CONFIG.loopADeadlineSec`

## ❌ VIOLATIONS

### 1. Executor Re-Encodes Steps (Violates "Dumb Submitter" Rule)
- **Location**: `apps/cli/src/arb-execute.ts:1421-1522`
- **Issue**: `--amountInUsd` override decodes and re-encodes step calldata
- **Violation**: Architecture says executor should NOT "re-encode calldata" or "change sizing unless it also rebuilds steps and minOut/minProfit"
- **Current Behavior**: 
  - Decodes swap calldata
  - Rescales amounts
  - Re-encodes with new amounts/deadlines
  - Updates `minHypeProfit` proportionally
- **Recommendation**: 
  - **Option A**: Remove `--amountInUsd` override entirely (recommended per architecture)
  - **Option B**: Implement full candidate rebuilding (re-quote, re-encode via adapters)

### 2. Sizing Uses USD Notional (Not Percentage-Based)
- **Location**: `apps/cli/src/arb-execute.ts:1421-1459`
- **Issue**: `--amountInUsd` requires price conversion (HYPE/USD) which is fragile
- **Architecture Gap**: No percentage-based sizing (`--amountBps` or `--balancePercent`)
- **Recommendation**: Replace with:
  - `--amountBps=<number>`: Execute at X% of candidate's original size (e.g., `5000` = 50%)
  - `--balancePercent=<number>`: Use X% of wallet balance (e.g., `10` = 10%)

### 3. Deadline Override in Executor
- **Location**: `apps/cli/src/arb-execute.ts:1469-1507`
- **Issue**: Executor refreshes deadline when resizing
- **Violation**: Architecture says executor should NOT "override deadlines"
- **Note**: This is necessary for expired candidates, but violates the contract

## ⚠️ EDGE CASES / POTENTIAL ISSUES

### 1. Step Chaining Logic
- **Location**: `apps/cli/src/arb-execute.ts:1484-1496`
- **Status**: ✅ Correctly ensures `step[i+1].amountIn = step[i].amountOutMinimum`
- **Note**: This is correct but only works when executor re-encodes (which violates architecture)

### 2. Slippage Relaxation on Resize
- **Location**: `apps/cli/src/arb-execute.ts:1472`
- **Status**: ⚠️ Adds 50 bps slippage relaxation when resizing
- **Issue**: This is a workaround for non-linear price impact, but suggests sizing override is fragile

### 3. Router Allowlist Check
- **Location**: `packages/core/src/exec/executeCandidate.ts:74-89`
- **Status**: ✅ Pre-checks all unique targets are whitelisted
- **Note**: This is good defensive programming

## 📋 CHECKLIST COMPARISON

| Check | Architecture Requirement | Actual Implementation | Status |
|-------|------------------------|----------------------|--------|
| 1. Targets | Step targets are routers/executionRouters (not pools) | ✅ Adapters return router addresses | ✅ PASS |
| 2. Recipients | Swap calldata routes outputs to ARB_CONTRACT | ✅ `recipient: arbContract` in all steps | ✅ PASS |
| 3. Token Flow | After funding, contract owns tokenIn; after leg1, owns tokenMid | ✅ Steps output to arbContract | ✅ PASS |
| 4. Approvals | Arb contract has allowance to each router for each token | ✅ `approve-all.ts` handles this | ✅ PASS |
| 5. Sizing Overrides | If override size, rebuild steps/minOut/minProfit | ❌ Re-encodes but doesn't re-quote | ⚠️ PARTIAL |
| 6. Profit Unit | minHypeProfit in HYPE wei | ✅ `usdToTokenAmount(..., 18)` | ✅ PASS |
| 7. Deadline | Deadline in seconds, safely in future | ✅ `now + 300` seconds | ✅ PASS |

## 🔧 RECOMMENDED FIXES

### Priority 1: Remove or Fix Sizing Override
**Current**: `--amountInUsd` re-encodes steps (violates architecture)
**Options**:
1. **Remove override** (simplest, matches architecture)
2. **Implement percentage-based sizing**:
   - `--amountBps=<number>`: Scale candidate by X bps (e.g., `5000` = 50%)
   - `--balancePercent=<number>`: Use X% of wallet HYPE balance
3. **Full rebuild** (most correct but complex):
   - Re-quote at new size
   - Re-encode via adapters
   - Recompute minOut/minProfit

### Priority 2: Deadline Handling
**Current**: Executor refreshes deadline when resizing
**Fix**: Scanner should generate candidates with longer deadlines, or executor should reject expired candidates

### Priority 3: Error Messages
**Current**: "Too little received" suggests slippage issues
**Fix**: If keeping sizing override, increase slippage relaxation or re-quote at new size

## 📝 NOTES

- The scanner implementation is **architecturally correct** (Phase 2, adapter parity, correct targets/recipients)
- The executor's `--amountInUsd` override is a **convenience feature** that violates the "dumb submitter" principle
- The architecture contract is strict by design - it ensures candidates are fully executable without modification
- Current errors ("Too little received") are likely due to:
  1. Stale candidates (pool state changed)
  2. Fragile USD→HYPE conversion
  3. Non-linear price impact not accounted for in proportional rescaling

