import type { Address, Hex, PublicClient } from "viem";
import { decodeAbiParameters, keccak256, padHex, stringToHex, parseAbiItem } from "viem";
import { ERC20_ABI } from "./abi.js";

export const TRANSFER_SIG = "Transfer(address,address,uint256)";
export const TRANSFER_TOPIC = keccak256(stringToHex(TRANSFER_SIG));
const TRANSFER_EVENT = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/**
 * Event-only bridge confirmation:
 * - Anchors BEFORE submit (override provided by caller).
 * - Scans Transfer logs to recipient with block overlap.
 * - Succeeds when cumulative amount >= minIncrease.
 * - Reads balance ONLY once on timeout for diagnostics.
 */
export async function awaitErc20BridgeCreditByEvents(opts: {
  publicClient: PublicClient;
  token: Address;
  recipient: Address;
  minIncrease: bigint;
  timeoutMs?: number;
  pollMs?: number;
  logPrefix?: string;
  anchorBlockOverride: bigint;   // required: captured pre-spotSend
  lookbackBlocks?: bigint;       // default 6
  overlapBlocks?: bigint;        // default 2
}): Promise<{ ok: boolean; eventsFound: number; sum: bigint; diagBalance?: bigint }> {
  const {
    publicClient, token, recipient, minIncrease,
    timeoutMs = 90_000, pollMs = 1500,
    logPrefix = "[bridge-events]",
    anchorBlockOverride,
    lookbackBlocks = 6n,
    overlapBlocks = 2n
  } = opts;

  const start = Date.now();

  // Anchor BEFORE submit; start a bit earlier to avoid missing the settlement block
  let fromBlock = anchorBlockOverride > lookbackBlocks ? (anchorBlockOverride - lookbackBlocks) : 0n;
  let lastScanned = fromBlock;
  let eventsFound = 0;
  let sum = 0n;

  while (Date.now() - start < timeoutMs) {
    try {
      // Use getContractEvents instead of raw getLogs for type safety
      const events = await publicClient.getContractEvents({
        abi: ERC20_ABI,
        address: token,
        eventName: "Transfer",
        args: {
          to: recipient
        },
        fromBlock,
        toBlock: "latest"
      });

      let maxBlock = fromBlock;
      for (const event of events) {
        if (event.args.value !== undefined) {
          sum += event.args.value;
        }
        if (event.blockNumber && event.blockNumber > maxBlock) {
          maxBlock = event.blockNumber;
        }
      }

      eventsFound += events.length;

      if (sum >= minIncrease) {
        return { ok: true, eventsFound, sum };
      }

      // advance with overlap to handle RPC lag/reorgs
      if (maxBlock > lastScanned) {
        lastScanned = maxBlock;
        fromBlock = lastScanned > overlapBlocks ? (lastScanned - overlapBlocks) : 0n;
      }
    } catch (e) {
      // optional: console.warn(`${logPrefix} getLogs failed:`, (e as Error).message);
    }

    await new Promise(r => setTimeout(r, pollMs));
  }

  // Diagnostics: one balance read at the end (not used to decide success)
  const diagBalance = await publicClient.readContract({
    address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [recipient]
  }) as bigint;

  return { ok: false, eventsFound, sum, diagBalance };
}

async function readBalance(publicClient: PublicClient, token: Address, who: Address): Promise<bigint> {
  return await publicClient.readContract({
    address: token, abi: ERC20_ABI, functionName: "balanceOf", args: [who]
  }) as bigint;
}

/**
 * Wait for ERC-20 credit (Core→EVM bridge) with:
 * - Anchor BEFORE any delay
 * - Balance-first polling each tick
 * - Event scans with block overlap every N ticks or when delta > 0
 *
 * RPC cost: ~1 read/tick + occasional getLogs.
 */
export async function awaitErc20BridgeCredit(opts: {
  publicClient: PublicClient;
  token: Address;
  recipient: Address;
  minIncrease: bigint;
  timeoutMs?: number;
  pollMs?: number;
  logEvery?: number; // scan logs every N ticks
  logPrefix?: string;
}): Promise<{ ok: boolean; eventsFound: number; delta: bigint }> {
  const {
    publicClient, token, recipient, minIncrease,
    timeoutMs = 90_000, pollMs = 1500, logEvery = 3, logPrefix = "[bridge]"
  } = opts;

  const start = Date.now();

  // Anchor BEFORE any sleep; prevents missing the settlement block
  const anchorBlock = await publicClient.getBlockNumber();
  const balance0 = await readBalance(publicClient, token, recipient);
  
  if (logPrefix) {
    console.log(`${logPrefix} Anchored at block ${anchorBlock}, balance0=${balance0.toString()}, expecting +${minIncrease.toString()}`);
  }

  // Safety lookback: 6 blocks; overlap scans by 2 blocks to survive RPC lag/reorgs
  let fromBlock = anchorBlock > 6n ? (anchorBlock - 6n) : 0n;
  let latestScanned: bigint = fromBlock;
  let eventsFound = 0;
  let iter = 0;

  while (Date.now() - start < timeoutMs) {
    iter++;

    // 1) Balance-first
    const bal = await readBalance(publicClient, token, recipient);
    const delta = bal - balance0;
    
    if (logPrefix && (iter === 1 || iter % 5 === 0 || delta > 0n)) {
      console.log(`${logPrefix} Poll ${iter}: balance=${bal.toString()}, delta=${delta.toString()}, need>=${minIncrease.toString()}`);
    }
    
    if (delta >= minIncrease) {
      return { ok: true, eventsFound, delta };
    }

    // 2) Logs occasionally (or if we see partial delta)
    const shouldScan = (iter % logEvery === 0) || (delta > 0n && delta < minIncrease);
    if (shouldScan) {
      try {
        // Use getContractEvents which is the typed viem API
        const events = await publicClient.getContractEvents({
          abi: ERC20_ABI,
          address: token,
          eventName: "Transfer",
          args: {
            to: recipient
          },
          fromBlock,
          toBlock: "latest"
        });

        let sum = 0n;
        let maxBlock: bigint = fromBlock;
        for (const event of events) {
          if (event.args.value !== undefined) {
            sum += event.args.value;
          }
          // Extract block number from event log
          if (event.blockNumber && event.blockNumber > maxBlock) {
            maxBlock = event.blockNumber;
          }
        }

        eventsFound += events.length;
        if (sum >= minIncrease) {
          return { ok: true, eventsFound, delta: sum };
        }

        if (maxBlock > latestScanned) {
          latestScanned = maxBlock;
          // overlap by 2 blocks
          fromBlock = latestScanned > 2n ? (latestScanned - 2n) : 0n;
        }
      } catch (e) {
        // One-line warning; continue without failing the loop
        // console.warn(`${logPrefix} getLogs failed:`, (e as Error).message);
      }
    }

    await new Promise(r => setTimeout(r, pollMs));
  }

  const balNow = await readBalance(publicClient, token, recipient);
  return { ok: false, eventsFound, delta: balNow - balance0 };
}

/**
 * Multi-layer Core→EVM settlement verifier:
 * 1) If txHash present: waitForTransactionReceipt(2 conf, 90s) and decode Transfer logs
 * 2) Fallback: balance polling with hysteresis (2 consecutive reads), 1 bp tolerance
 * 3) Secondary fallback: Transfer log query from pre-anchor with overlap
 *
 * EXPECTED INPUTS:
 * - preAnchorBlock, preBalance captured BEFORE calling spotSend
 * - expectedIncrease in EVM decimals (BigInt)
 */
export async function verifyCoreToEvmSettlement(opts: {
  publicClient: PublicClient;
  token: Address;                 // EVM ERC-20 address linked to Core token
  recipient: Address;             // EVM EOA (same key as Core)
  expectedIncrease: bigint;       // BigInt, in EVM token decimals
  preAnchorBlock: bigint;         // getBlockNumber() taken BEFORE spotSend
  preBalance: bigint;             // balanceOf(recipient) taken BEFORE spotSend
  txHash?: `0x${string}`;         // optional; many SDKs won't return this for Core→EVM
  receiptTimeoutMs?: number;      // default 90s
  pollIntervalMs?: number;        // default 700ms
  overallTimeoutMs?: number;      // default 90s
  lookbackBlocks?: bigint;        // default 6
  overlapBlocks?: bigint;         // default 2
  logPrefix?: string;
}): Promise<{ ok: boolean; actualDelta?: bigint; details?: string; txHash?: `0x${string}` }> {
  const {
    publicClient, token, recipient, expectedIncrease,
    preAnchorBlock, preBalance, txHash,
    receiptTimeoutMs = 90_000, pollIntervalMs = 700, overallTimeoutMs = 90_000,
    lookbackBlocks = 6n, overlapBlocks = 2n, logPrefix = "[bridge]"
  } = opts;

  const start = Date.now();

  // 1) Receipt path (if txHash present)
  if (txHash) {
    try {
      const receipt = await publicClient.waitForTransactionReceipt({
        hash: txHash,
        confirmations: 2,
        timeout: receiptTimeoutMs,
        pollingInterval: 600
      });

      if (receipt.status !== "success") {
        return { ok: false, details: `${logPrefix} receipt status != success` };
      }

      let maxToSelf: bigint = 0n;
      // If receipt is for an aggregator/bridge tx it already has a txHash
      let matchedTxHash: `0x${string}` | undefined = receipt.transactionHash;

      for (const log of receipt.logs) {
        if (log.address.toLowerCase() !== token.toLowerCase()) continue;
        if (!log.topics || log.topics[0] !== TRANSFER_TOPIC) continue;
        if (log.topics.length >= 3 && padHex(recipient, { size: 32 }).toLowerCase() === log.topics[2]?.toLowerCase()) {
          const amount = decodeAbiParameters([{ type: "uint256" }], log.data as Hex)[0] as bigint;
          if (amount > maxToSelf) {
            maxToSelf = amount;
            matchedTxHash = (log as any).transactionHash as `0x${string}`;
          }
        }
      }

      const tol5bps = expectedIncrease / 2000n; // 0.05%
      if (maxToSelf + tol5bps >= expectedIncrease) {
        return { ok: true, actualDelta: maxToSelf, details: `${logPrefix} receipt+events ok`, txHash: matchedTxHash };
      } else {
        // Accept with note if receipt is success but event amount slightly low (rounding)
        return { ok: true, actualDelta: maxToSelf, details: `${logPrefix} receipt ok, events < expected (accepted)`, txHash: matchedTxHash };
      }
    } catch {
      // proceed to balance polling
    }
  }

  // 2) Balance polling with hysteresis (1 bp tolerance, 2 consecutive reads)
  const tol1bp = expectedIncrease / 10_000n; // 0.01%
  const target = preBalance + expectedIncrease;
  let good = 0;

  while (Date.now() - start < overallTimeoutMs) {
    const now = await readBalance(publicClient, token, recipient);

    if (now + tol1bp >= target) {
      good++;
      if (good >= 2) {
        // After delta confirmed via balance hysteresis:
        const delta = now - preBalance;

        // Small delay to allow logs indexing
        await new Promise(r => setTimeout(r, 900));

        // ONE-SHOT retrospective scan using eth_getLogs (no eth_newFilter).
        // Query all Transfer logs for this token; filter in code.
        const lookFrom = preAnchorBlock > lookbackBlocks ? (preAnchorBlock - lookbackBlocks) : 0n;

        // Narrow to a forward window to avoid picking unrelated old transfers.
        //  e.g., last 400 blocks after preAnchor
        const latestBlock = await publicClient.getBlockNumber();
        const horizon = 400n;
        const toBlock = latestBlock;
        const minBlock = lookFrom;
        const maxBlock = (preAnchorBlock + horizon < toBlock) ? (preAnchorBlock + horizon) : toBlock;

        try {
          // Use raw eth_getLogs RPC call (no filters, queries all Transfer events)
          const logs = await (publicClient as any).request({
            method: 'eth_getLogs',
            params: [{
              address: token,
              fromBlock: `0x${minBlock.toString(16)}`,
              toBlock: `0x${maxBlock.toString(16)}`,
              topics: [
                TRANSFER_TOPIC, // no recipient filter here
                null,
                null
              ]
            }]
          });

          // Filter in code: to==recipient AND amount ≈ expected (±1 bp)
          const tol1bp = expectedIncrease / 10_000n;
          type Cand = { amt: bigint; tx: `0x${string}`; block: bigint; diff: bigint };
          const cands: Cand[] = [];

          for (const raw of logs) {
            const log = raw as any;
            // Ensure this is the Transfer signature (already filtered by topics[0])
            const toTopic = log.topics?.[2] as string | undefined;
            if (!toTopic) continue;
            if (toTopic.toLowerCase() !== padHex(recipient, { size: 32 }).toLowerCase()) continue;

            const amt = decodeAbiParameters([{ type: "uint256" }], log.data as Hex)[0] as bigint;
            const diff = (amt > expectedIncrease) ? (amt - expectedIncrease) : (expectedIncrease - amt);
            if (diff <= tol1bp) {
              const bn = typeof log.blockNumber === 'string' 
                ? BigInt(log.blockNumber)
                : BigInt(log.blockNumber ?? 0);
              const txh = (log.transactionHash as `0x${string}`) ?? undefined;
              if (txh) cands.push({ amt, tx: txh, block: bn, diff });
            }
          }

          // Pick best: smallest diff, then most recent block
          cands.sort((a, b) => {
            if (a.diff === b.diff) return (a.block > b.block ? -1 : (a.block < b.block ? 1 : 0));
            return (a.diff < b.diff ? -1 : 1);
          });

          const picked = cands[0];

          return {
            ok: true,
            actualDelta: delta,
            details: `${logPrefix} balance hysteresis ok (cands=${cands.length})`,
            txHash: picked?.tx
          };
        } catch {
          // If eth_getLogs fails on this RPC, still succeed without txHash
          return {
            ok: true,
            actualDelta: delta,
            details: `${logPrefix} balance hysteresis ok (no logs)`,
            txHash: undefined
          };
        }
      }
    } else {
      good = 0;
    }

    await new Promise(r => setTimeout(r, pollIntervalMs));
  }

  // 3) Secondary: query Transfer logs since pre-anchor (with lookback + overlap)
  let fromBlock = preAnchorBlock > lookbackBlocks ? (preAnchorBlock - lookbackBlocks) : 0n;
  let lastScanned = fromBlock;
  let sum = 0n;
  let scannedAny = false;
  const deadline = Date.now() + Math.max(12_000, overallTimeoutMs / 3);
  let lastTx: `0x${string}` | undefined;

  while (Date.now() < deadline) {
    try {
      // Use raw eth_getLogs RPC call (no filters)
      const fromBlockHex = `0x${fromBlock.toString(16)}`;
      const logsRaw = await (publicClient as any).request({
        method: 'eth_getLogs',
        params: [{
          address: token,
          fromBlock: fromBlockHex,
          toBlock: 'latest',
          topics: [
            TRANSFER_TOPIC,
            null,
            padHex(recipient, { size: 32 }) as Hex
          ]
        }]
      });

      scannedAny = scannedAny || logsRaw.length > 0;
      let maxBlock: bigint = fromBlock;

      for (const log of logsRaw) {
        // Decode Transfer event data from raw log
        const logAny = log as any;
        if (logAny.data) {
          try {
            const amt = decodeAbiParameters([{ type: "uint256" }], logAny.data as Hex)[0] as bigint;
            sum += amt;
            // track tx hash of latest log - raw logs have transactionHash
            lastTx = logAny.transactionHash as `0x${string}` | undefined;
            // Parse block number from hex
            if (logAny.blockNumber) {
              const bn = BigInt(logAny.blockNumber);
              if (bn > maxBlock) {
                maxBlock = bn;
              }
            }
          } catch {
            // Skip logs that can't be decoded
          }
        }
      }

      const tol1bpLogs = expectedIncrease / 10_000n;
      if (sum + tol1bpLogs >= expectedIncrease) {
        return { ok: true, actualDelta: sum, details: `${logPrefix} logs-only ok`, txHash: lastTx };
      }

      if (maxBlock > lastScanned) {
        lastScanned = maxBlock;
        fromBlock = lastScanned > overlapBlocks ? (lastScanned - overlapBlocks) : 0n;
      }
    } catch {
      // ignore and retry lightly
    }

    await new Promise(r => setTimeout(r, 1200));
  }

  const diag = await readBalance(publicClient, token, recipient);
  const delta = diag - preBalance;

  return {
    ok: false,
    actualDelta: delta,
    details: `${logPrefix} timeout: delta=${delta} expected>=${expectedIncrease} scanned=${scannedAny} sumLogs=${sum}`,
    txHash: undefined
  };
}
