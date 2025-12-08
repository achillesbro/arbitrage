import { config } from "dotenv";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { type Address } from "viem";

// Load .env from project root
const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
config({ path: resolve(__dirname, "../../../.env") });
import {
  makeClients,
  getPoolFactory,
  getRouterProfileForFactory,
  buildSwapCalldataFromProfile,
  ensureApproval,
  quoteExactInputSingle,
  applySlippage,
  checkPool,
  decodeRevertReason,
  type V3SwapParams
} from "@amm-arb-bot/core";

// Quote history for sanity checks (in-memory, last 10 quotes)
const quoteHistory: Array<{ timestamp: number; amountOut: bigint; sqrtPriceX96: bigint }> = [];
const MAX_QUOTE_HISTORY = 10;
const MAX_QUOTE_AGE_SECONDS = 30; // Max age for quote to be considered fresh
const MAX_SLIPPAGE_BPS = 500; // Max 5% slippage allowed
const MIN_POOL_LIQUIDITY = 1000n; // Minimum pool liquidity threshold

interface SwapLog {
  timestamp: number;
  quoteAmountOut: string;
  amountOutMinimum: string;
  poolSqrtPriceX96: string;
  slippageBps: number;
  simError?: string;
  simSuccess: boolean;
  executionBlock?: bigint;
  executionStatus?: "success" | "reverted";
  actualAmountOut?: string;
}

async function main() {
  const RPC = process.env.HYPEREVM_RPC_URL!;
  const PK  = process.env.PRIVATE_KEY! as `0x${string}`;
  const CHAIN_ID = Number(process.env.CHAIN_ID ?? "999");
  const WALLET = process.env.WALLET_ADDRESS! as Address;

  // Minimal test: USDC -> WHYPE on a known HyperSwap V3 pool (fee 3000)
  const poolAddress = process.env.TEST_POOL as Address || "0xe712d505572b3f84c1b4deb99e1beab9dd0e23c9";
  const tokenIn  = (process.env.TEST_TOKEN_IN  as Address) || "0xb88339CB7199b77E23DB6E890353E22632Ba630f"; // USDC (6d)
  const tokenOut = (process.env.TEST_TOKEN_OUT as Address) || "0x5555555555555555555555555555555555555555"; // WHYPE (18d)
  const amountIn = BigInt(5_000_000); // 5 USDC (6 decimals)
  const fee      = 3000;               // 0.3%
  const sqrtPriceLimitX96 = 0n;        // no limit in canary
  const deadline = BigInt(Math.floor(Date.now()/1000) + 600);
  const slippageBps = Number(process.env.SLIPPAGE_BPS ?? "100"); // Default 100 bps (1% slippage)

  // Quoter addresses
  const QUOTER_V2 = (process.env.QUOTER_V2 as Address) || "0x03A918028f22D9E1473B7959C927AD7425A45C7C" as Address;
  const QUOTER_V1 = (process.env.QUOTER_V1 as Address) || "0xF865716B90f09268fF12B6B620e14bEC390B8139" as Address;

  const { pub, wallet } = makeClients(RPC, CHAIN_ID, PK);
  const swapLog: SwapLog = {
    timestamp: Date.now(),
    quoteAmountOut: "",
    amountOutMinimum: "",
    poolSqrtPriceX96: "",
    slippageBps,
    simSuccess: false
  };

  console.log("🔒 Starting pre-flight checks...\n");

  // 1) Pre-check: Pool existence + fee tier
  console.log("1️⃣  Checking pool existence and fee tier...");
  const poolInfo = await checkPool(pub as any, poolAddress, tokenIn, tokenOut, fee);
  if (!poolInfo.exists) {
    throw new Error(`Pool check failed: ${poolInfo.error || "Pool does not exist or invalid"}`);
  }
  console.log(`   ✅ Pool exists: ${poolAddress}`);
  console.log(`   ✅ Fee tier: ${poolInfo.fee}`);
  console.log(`   ✅ Liquidity: ${poolInfo.liquidity.toString()}`);
  console.log(`   ✅ sqrtPriceX96: ${poolInfo.sqrtPriceX96.toString()}`);
  
  if (poolInfo.liquidity < MIN_POOL_LIQUIDITY) {
    throw new Error(`Pool liquidity too low: ${poolInfo.liquidity.toString()} < ${MIN_POOL_LIQUIDITY.toString()}`);
  }
  swapLog.poolSqrtPriceX96 = poolInfo.sqrtPriceX96.toString();

  // 2) Pre-check: Token balance
  console.log("\n2️⃣  Checking token balance...");
  const { parseAbi } = await import("viem");
  const ERC20_ABI = parseAbi(["function balanceOf(address) view returns (uint256)"]);
  const balance = await pub.readContract({
    address: tokenIn,
    abi: ERC20_ABI,
    functionName: "balanceOf",
    args: [WALLET]
  }) as bigint;
  console.log(`   Balance: ${balance.toString()} (${Number(balance) / 1e6} USDC with 6 decimals)`);
  console.log(`   Required: ${amountIn.toString()} (${Number(amountIn) / 1e6} USDC)`);
  if (balance < amountIn) {
    throw new Error(`Insufficient balance: have ${balance.toString()}, need ${amountIn.toString()}`);
  }
  console.log("   ✅ Balance sufficient");

  // 3) Resolve factory and router profile (needed for approval check)
  console.log("\n3️⃣  Resolving router profile...");
  const factory = await getPoolFactory(pub as any, poolAddress);
  const profile = await getRouterProfileForFactory(pub as any, factory);
  console.log(`   ✅ Router: ${profile.address} (${profile.routerKind})`);

  // 4) Pre-check: Allowance
  console.log("\n4️⃣  Checking/ensuring token approval...");
  const approvalResult = await ensureApproval(pub as any, wallet as any, tokenIn, WALLET, profile.address, amountIn);
  if (approvalResult.alreadyApproved) {
    console.log(`   ✅ Already approved (allowance: ${approvalResult.allowance.toString()})`);
  }
  const ERC20_FULL_ABI = parseAbi([
    "function balanceOf(address) view returns (uint256)",
    "function allowance(address owner, address spender) view returns (uint256)"
  ]);
  const allowance = approvalResult.alreadyApproved 
    ? approvalResult.allowance 
    : await pub.readContract({
        address: tokenIn,
        abi: ERC20_FULL_ABI,
        functionName: "allowance",
        args: [WALLET, profile.address]
      }) as bigint;
  
  if (allowance < amountIn) {
    throw new Error(`Insufficient allowance: have ${allowance.toString()}, need ${amountIn.toString()}`);
  }
  console.log("   ✅ Allowance sufficient");

  // 5) Get quote from quoter
  console.log("\n5️⃣  Getting quote from quoter...");
  const quoteStartTime = Date.now();
  let quote;
  try {
    quote = await quoteExactInputSingle(
      pub as any,
      QUOTER_V2,
      QUOTER_V1,
      {
        tokenIn,
        tokenOut,
        fee,
        amountIn,
        sqrtPriceLimitX96
      }
    );
    console.log(`   ✅ Quote from Quoter${quote.version}: ${quote.amountOut.toString()}`);
    if (quote.version === "V2" && quote.gasEstimate) {
      console.log(`   Gas estimate: ${quote.gasEstimate.toString()}`);
    }
    if (quote.sqrtPriceX96After) {
      console.log(`   sqrtPriceX96After: ${quote.sqrtPriceX96After.toString()}`);
    }
  } catch (e) {
    console.error("   ❌ Failed to get quote:", e instanceof Error ? e.message : String(e));
    throw e;
  }

  const quoteAge = (Date.now() - quoteStartTime) / 1000;
  if (quoteAge > MAX_QUOTE_AGE_SECONDS) {
    throw new Error(`Quote too old: ${quoteAge.toFixed(2)}s > ${MAX_QUOTE_AGE_SECONDS}s`);
  }
  swapLog.quoteAmountOut = quote.amountOut.toString();

  // 6) Sanity check: Compare with quote history
  if (quoteHistory.length > 0) {
    const avgQuote = quoteHistory.reduce((sum, q) => sum + q.amountOut, 0n) / BigInt(quoteHistory.length);
    const deviation = quote.amountOut > avgQuote 
      ? (quote.amountOut - avgQuote) * 10000n / avgQuote
      : (avgQuote - quote.amountOut) * 10000n / avgQuote;
    const deviationBps = Number(deviation);
    console.log(`   📊 Quote deviation from history: ${deviationBps.toFixed(2)} bps`);
    if (deviationBps > 1000) { // More than 10% deviation
      console.warn(`   ⚠️  Large quote deviation detected! This might indicate stale or manipulated pool state.`);
    }
  }

  // 7) Apply slippage and validate
  console.log("\n7️⃣  Applying slippage...");
  if (slippageBps > MAX_SLIPPAGE_BPS) {
    throw new Error(`Slippage too high: ${slippageBps} bps > ${MAX_SLIPPAGE_BPS} bps`);
  }
  const amountOutMinimum = applySlippage(quote.amountOut, slippageBps);
  console.log(`   ✅ Applied ${slippageBps} bps slippage`);
  console.log(`   Quote: ${quote.amountOut.toString()}`);
  console.log(`   Min out: ${amountOutMinimum.toString()}`);
  swapLog.amountOutMinimum = amountOutMinimum.toString();

  // Update quote history
  quoteHistory.push({
    timestamp: Date.now(),
    amountOut: quote.amountOut,
    sqrtPriceX96: quote.sqrtPriceX96After || poolInfo.sqrtPriceX96
  });
  if (quoteHistory.length > MAX_QUOTE_HISTORY) {
    quoteHistory.shift();
  }

  // 8) Build calldata
  console.log("\n8️⃣  Building swap calldata...");
  const params: V3SwapParams = {
    tokenIn, tokenOut, fee,
    recipient: WALLET,
    deadline, amountIn,
    amountOutMinimum,
    sqrtPriceLimitX96,
    poolAddress
  };
  const built = buildSwapCalldataFromProfile(profile, params);
  console.log(`   ✅ Calldata built: ${(built.calldata.length - 2) / 2} bytes`);

  // 9) Simulate with pending block tag
  console.log("\n9️⃣  Simulating transaction...");
  let callRes;
  let simError: string | undefined;
  try {
    // Try with 'pending' first, fallback to 'latest'
    try {
      callRes = await pub.call({
        to: profile.address,
        data: built.calldata,
        blockTag: "pending"
      });
      console.log("   ✅ Simulation successful (pending block)");
      swapLog.simSuccess = true;
    } catch (e) {
      // Fallback to latest
      callRes = await pub.call({
        to: profile.address,
        data: built.calldata,
        blockTag: "latest"
      });
      console.log("   ✅ Simulation successful (latest block)");
      swapLog.simSuccess = true;
    }
    if (callRes) {
      console.log(`   Return data length: ${callRes.data?.length ?? 0}`);
    }
  } catch (e) {
    simError = decodeRevertReason(e);
    console.error(`   ❌ Simulation failed: ${simError}`);
    swapLog.simError = simError;
    swapLog.simSuccess = false;
    
    // Check if it's STF or other known errors
    if (simError.includes("STF")) {
      console.error("   ⚠️  STF error detected - usually indicates allowance/balance/state visibility issue");
    }
  }

  // 10) Guarded execution policy
  console.log("\n🔟 Execution policy check...");
  const canExecute = 
    balance >= amountIn &&
    allowance >= amountIn &&
    poolInfo.exists &&
    poolInfo.liquidity >= MIN_POOL_LIQUIDITY &&
    quoteAge < MAX_QUOTE_AGE_SECONDS &&
    slippageBps <= MAX_SLIPPAGE_BPS;

  if (!canExecute) {
    throw new Error("Execution policy check failed - cannot proceed");
  }
  console.log("   ✅ All execution policy checks passed");

  if (!swapLog.simSuccess) {
    console.log("\n⚠️  Simulation failed but execution policy checks passed.");
    console.log("   Proceeding with execution (guarded mode)...");
    console.log(`   Reason: ${simError || "Unknown"}`);
  }

  // 11) Execute transaction
  console.log("\n1️⃣1️⃣ Executing transaction...");
  console.log(`   Router: ${profile.address}`);
  console.log(`   Amount in: ${amountIn.toString()} (${Number(amountIn) / 1e6} USDC)`);
  console.log(`   Min out: ${amountOutMinimum.toString()} (${Number(amountOutMinimum) / 1e18} WHYPE)`);
  
  const sendHash = await wallet.sendTransaction({
    to: profile.address,
    data: built.calldata
  });

  console.log(`\n✅ Transaction sent!`);
  console.log(`   Hash: ${sendHash}`);
  console.log(`   Waiting for confirmation...`);
  
  const receipt = await pub.waitForTransactionReceipt({ hash: sendHash });
  swapLog.executionBlock = receipt.blockNumber;
  swapLog.executionStatus = receipt.status === "success" ? "success" : "reverted";
  
  console.log(`\n✅ Transaction confirmed!`);
  console.log(`   Block: ${receipt.blockNumber}`);
  console.log(`   Status: ${receipt.status === "success" ? "✅ Success" : "❌ Reverted"}`);
  
  if (receipt.status === "reverted") {
    console.log(`   ⚠️  Transaction reverted - check the transaction on explorer for details`);
  }

  // 12) Logging - output comprehensive log
  console.log("\n1️⃣2️⃣ Swap Execution Log:");
  // Convert BigInt values to strings for JSON serialization
  const logForJson = {
    ...swapLog,
    executionBlock: swapLog.executionBlock?.toString()
  };
  console.log(JSON.stringify(logForJson, null, 2));
  
  // Log quote history stats
  if (quoteHistory.length > 1) {
    const quotes = quoteHistory.map(q => Number(q.amountOut));
    const minQuote = Math.min(...quotes);
    const maxQuote = Math.max(...quotes);
    const avgQuote = quotes.reduce((a, b) => a + b, 0) / quotes.length;
    console.log(`\n📊 Quote History Stats (last ${quoteHistory.length} quotes):`);
    console.log(`   Min: ${minQuote}`);
    console.log(`   Max: ${maxQuote}`);
    console.log(`   Avg: ${avgQuote.toFixed(0)}`);
    console.log(`   Current: ${Number(quote.amountOut)}`);
  }
}

main().catch((e) => {
  console.error("\n❌ Fatal error:", e);
  process.exit(1);
});
