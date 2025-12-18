# Test Commands for HYPE-Based Sizing Refactor

All commands assume you're running from the repo root (`/Users/eloimagniez/arbitrage`).

## Prerequisites

Ensure you have:
- `.env` file with `PRIVATE_KEY` and `RPC` (or `HYPEREVM_RPC_URL`)
- Pool metadata cache (run scanner first if needed)

---

## Test 1: Generate Candidates (Verify Plan is Included)

```bash
npx tsx apps/cli/src/scan-arb-v2.ts --scan --json
```

**Expected:**
- Scanner runs and finds opportunities
- `.cache/candidates.json` is created/updated
- Each candidate includes a `plan` field with `legs[]` array
- Verify with: `cat .cache/candidates.json | jq '.[0].plan'`

---

## Test 2: Execute with Default Size (Simulate-Only)

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --simulate-only
```

**Expected:**
- Loads candidate #0 from cache
- Shows candidate info (pair, steps, profit, deadline)
- Shows steps summary (index, target, selector, value)
- Runs simulation
- Shows "✅ simulation ok" or detailed error if it fails
- Exits without broadcasting (simulate-only mode)
- **No rebuild** (using original candidate size)

---

## Test 3: Execute with Capped Size (Rebuild Expected)

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --maxAmountHype=1 --simulate-only
```

**Expected:**
- Loads candidate #0
- Shows "🔨 REBUILD: re-quoting and re-encoding at new size"
- Shows size override info (Original vs Target)
- Method: "rebuilt (re-quoted + re-encoded)"
- Runs simulation with rebuilt candidate
- Exits without broadcasting

**Verify rebuild worked:**
- Check logs for "rebuilt candidate" message
- New `amountHypeIn` should be ≤ 1 HYPE (if original was larger)

---

## Test 4: Try Forbidden USD Flag

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --amountInUsd=25
```

**Expected:**
- **Error message:** `--amountInUsd is not supported in --from-scanner mode. Use --amountHype or --maxAmountHype instead.`
- Exits with error code

---

## Test 5: Fast Resize Path (Unsafe, Opt-In)

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --maxAmountHype=1 --fast-resize --simulate-only
```

**Expected:**
- Shows "⚠️  FAST-RESIZE (unsafe): scaling candidate proportionally"
- Method: "fast-resize (unsafe proportional scaling)"
- Runs simulation
- May succeed or fail (unsafe scaling can cause slippage errors)

---

## Test 6: Exact HYPE Amount Override

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --amountHype=0.5 --simulate-only
```

**Expected:**
- Shows size override (Original vs Target = 0.5 HYPE)
- Rebuilds candidate at exactly 0.5 HYPE
- Runs simulation

---

## Test 7: Min Profit Override

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --minProfitHype=0.001 --simulate-only
```

**Expected:**
- Rebuilds candidate (minProfit override triggers rebuild)
- New `minHypeProfit` = 0.001 HYPE (or higher if estimated profit is greater)
- Runs simulation

---

## Test 8: Actual Execution (No Simulate-Only)

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --maxAmountHype=0.1
```

**Expected:**
- Rebuilds candidate at capped size
- Runs simulation automatically (default behavior)
- If simulation passes, broadcasts transaction
- Shows transaction hash

**⚠️ Warning:** This will actually send a transaction on-chain. Use a test account or small amounts.

---

## Test 9: Dry Run (Show What Would Be Sent)

```bash
npx tsx apps/cli/src/arb-execute.ts --from-scanner --index=0 --dry-run
```

**Expected:**
- Shows candidate constraints
- Shows what would be sent (to, value, data preview)
- Does NOT simulate or broadcast

---

## Test 10: Verify Plan Structure in JSON

```bash
cat .cache/candidates.json | jq '.[0] | {pairKey, steps: (.steps | length), plan: .plan}'
```

**Expected:**
- Shows candidate with `plan` field
- `plan.legs[]` should have same length as `steps[]` (or fewer if no funding/settlement)
- Each leg should have: `kind`, `pool`, `profileKey`, `tokenIn`, `tokenOut`

---

## Troubleshooting

### "pool metadata cache not found"
```bash
# Run scanner first to populate metadata
npx tsx apps/cli/src/scan-arb-v2.ts --scan --json
```

### "No candidates found"
```bash
# Run scanner to generate candidates
npx tsx apps/cli/src/scan-arb-v2.ts --scan --json
```

### Simulation fails with "Too little received"
- Pool state may have changed since candidate was generated
- Try regenerating candidates: `npx tsx apps/cli/src/scan-arb-v2.ts --scan --json`
- Or use `--fast-resize` (unsafe) to see if proportional scaling works

### TypeScript errors
```bash
# Rebuild core package
pnpm --filter @amm-arb-bot/core build
```

---

## Expected Log Output Examples

### Successful Rebuild:
```
🔨 REBUILD: re-quoting and re-encoding at new size

💵 Size override:
  Original: 18.409 HYPE
  Target: 1.0 HYPE
  Method: rebuilt (re-quoted + re-encoded)

📋 Steps (4):
  0: target=0x1ebdfc75… selector=0x414bf389 value=0
  1: target=0x76d91074… selector=0x414bf389 value=0
  2: target=0xaa26b8e5… selector=0x1679c792 value=0
  3: target=0x1ebdfc75… selector=0x414bf389 value=0

🧪 SIMULATE - Preflight eth_call of executeStepsFromHype
  isRouterAllowed(0x1ebdfc75...) = true
  ✅ simulation ok
  Gas estimate: 250000

✅ Simulation-only mode: not broadcasting transaction
```

### Fast Resize:
```
⚠️  FAST-RESIZE (unsafe): scaling candidate proportionally

💵 Size override:
  Original: 18.409 HYPE
  Target: 1.0 HYPE
  Method: fast-resize (unsafe proportional scaling)
```

### Forbidden USD Flag:
```
Error: --amountInUsd is not supported in --from-scanner mode. Use --amountHype or --maxAmountHype instead.
```

