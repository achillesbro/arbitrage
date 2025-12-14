/**
 * WebSocket-based Core→EVM settlement verification
 * Uses daemon's hot EVM WS connection for real-time Transfer event monitoring
 * Much faster than HTTP polling (~100ms vs 2-4s)
 */

import type { Address, PublicClient } from "viem";
import { decodeAbiParameters, padHex, type Hex } from "viem";
import { ERC20_ABI } from "./abi.js";
import { TRANSFER_TOPIC } from "./evmEvents.js";
import type { DaemonClient } from "./daemonClient.js";

/**
 * Start listening for Transfer events BEFORE submitting the bridge tx
 * Returns a promise that resolves when the Transfer is detected
 * 
 * Usage:
 *   const transferPromise = startTransferWatch(daemon, token, recipient, amount);
 *   await sdkSubmit(); // Submit bridge tx
 *   const result = await transferPromise; // Wait for Transfer event
 */
export function startTransferWatch(
  daemon: DaemonClient,
  token: Address,
  recipient: Address,
  minAmount: bigint,
  timeoutMs = 30_000,
  logPrefix = "[bridge-ws]"
): Promise<{ ok: boolean; txHash?: `0x${string}`; amount?: bigint; confirmTime?: number; error?: string }> {
  const t0 = Date.now();
  console.log(`${logPrefix} Subscribing to Transfer events for ${token} -> ${recipient}...`);
  
  // Fire off the subscription request
  const promise = daemon.evmWaitForTransfer({
    token,
    recipient,
    minAmount,
    timeoutMs
  });
  
  // Log when the call returns (should be quick - just setting up subscription)
  promise.then(result => {
    const elapsed = Date.now() - t0;
    console.log(`${logPrefix} Transfer detected! txHash=${result.txHash}, amount=${result.amount}, time=${result.confirmTime}ms (total ${elapsed}ms)`);
  }).catch(e => {
    const elapsed = Date.now() - t0;
    console.log(`${logPrefix} Transfer watch ended after ${elapsed}ms: ${e.message}`);
  });
  
  return promise.then(result => ({
    ok: true,
    txHash: result.txHash,
    amount: BigInt(result.amount),
    confirmTime: result.confirmTime
  })).catch(e => ({
    ok: false,
    error: e.message
  }));
}

/**
 * Fast Core→EVM settlement using daemon's EVM WS
 * Monitors Transfer events in real-time instead of polling balance
 * 
 * NOTE: For best performance, use startTransferWatch() BEFORE SDK submit
 */
export async function verifyCoreToEvmSettlementWs(opts: {
  daemon: DaemonClient;
  publicClient: PublicClient;
  token: Address;
  recipient: Address;
  expectedIncrease: bigint;
  preAnchorBlock: bigint;
  preBalance: bigint;
  txHash?: `0x${string}`;
  timeoutMs?: number;
  logPrefix?: string;
  /** Pre-started transfer watch promise (for fastest confirmation) */
  transferWatchPromise?: Promise<{ ok: boolean; txHash?: `0x${string}`; amount?: bigint; confirmTime?: number; error?: string }>;
}): Promise<{ ok: boolean; actualDelta?: bigint; details?: string; txHash?: `0x${string}` }> {
  const {
    daemon,
    publicClient,
    token,
    recipient,
    expectedIncrease,
    preAnchorBlock,
    preBalance,
    txHash,
    timeoutMs = 30_000,
    logPrefix = "[bridge-ws]",
    transferWatchPromise
  } = opts;

  const start = Date.now();
  const tol1bp = expectedIncrease / 10_000n; // 0.01% tolerance

  // 1) If we have a pre-started transfer watch, use it (fastest path!)
  if (transferWatchPromise) {
    console.log(`${logPrefix} Waiting for pre-subscribed Transfer event...`);
    const result = await transferWatchPromise;
    if (result.ok && result.txHash) {
      const elapsed = result.confirmTime ?? (Date.now() - start);
      return {
        ok: true,
        actualDelta: result.amount,
        details: `${logPrefix} WS event subscription (${elapsed}ms)`,
        txHash: result.txHash
      };
    }
    console.log(`${logPrefix} Transfer watch failed: ${result.error}, falling back to polling...`);
  }

  // 2) If txHash provided, use daemon's fast WS confirmation
  if (txHash) {
    try {
      console.log(`${logPrefix} Using daemon WS for txHash confirmation...`);
      const result = await daemon.evmWaitForTx(txHash, timeoutMs);
      
      if (result.receipt.status === 'success' || result.receipt.status === '0x1') {
        // Decode Transfer events from receipt
        const fullReceipt = await publicClient.getTransactionReceipt({ hash: txHash });
        let maxToSelf: bigint = 0n;
        
        for (const log of fullReceipt.logs) {
          if (log.address.toLowerCase() !== token.toLowerCase()) continue;
          if (!log.topics || log.topics[0] !== TRANSFER_TOPIC) continue;
          if (log.topics.length >= 3 && padHex(recipient, { size: 32 }).toLowerCase() === log.topics[2]?.toLowerCase()) {
            const amount = decodeAbiParameters([{ type: "uint256" }], log.data as Hex)[0] as bigint;
            if (amount > maxToSelf) {
              maxToSelf = amount;
            }
          }
        }
        
        if (maxToSelf + tol1bp >= expectedIncrease) {
          const elapsed = Date.now() - start;
          console.log(`${logPrefix} Confirmed via receipt in ${elapsed}ms`);
          return { 
            ok: true, 
            actualDelta: maxToSelf, 
            details: `${logPrefix} daemon WS receipt (${elapsed}ms)`, 
            txHash 
          };
        }
      }
    } catch (e: any) {
      console.log(`${logPrefix} Daemon WS failed: ${e.message}, falling back...`);
      // Fall through to balance polling
    }
  }

  // 3) Fast balance polling (50ms intervals)
  console.log(`${logPrefix} Using fast balance polling...`);
  const pollInterval = 50;
  const target = preBalance + expectedIncrease;
  let good = 0;
  let iteration = 0;

  while (Date.now() - start < timeoutMs) {
    iteration++;
    
    try {
      const now = await publicClient.readContract({
        address: token,
        abi: ERC20_ABI,
        functionName: "balanceOf",
        args: [recipient]
      }) as bigint;

      const delta = now - preBalance;
      
      if (iteration === 1 || iteration % 20 === 1) {
        console.log(`${logPrefix} Poll #${iteration}: delta=${delta.toString()}, need=${expectedIncrease.toString()}`);
      }

      if (now + tol1bp >= target) {
        good++;
        if (good >= 2) {
          const elapsed = Date.now() - start;
          console.log(`${logPrefix} Confirmed via polling in ${elapsed}ms (${iteration} polls)`);
          return {
            ok: true,
            actualDelta: delta,
            details: `${logPrefix} balance polling (${elapsed}ms)`,
            txHash: undefined
          };
        }
      } else {
        good = 0;
      }
    } catch (e: any) {
      // Ignore transient errors
    }

    await new Promise(r => setTimeout(r, pollInterval));
  }

  // Timeout
  return {
    ok: false,
    details: `${logPrefix} timeout after ${timeoutMs}ms`,
    txHash: undefined
  };
}
