/**
 * Batched pool state reader using viem multicall
 * 
 * Groups pools by family and reads state in batches to minimize RPC calls.
 * Uses viem's built-in multicall which aggregates calls into a single eth_call.
 */
import type { Address, PublicClient } from 'viem';
import type { PoolMeta, PoolState, V2PoolState, V3PoolState, BatchReadResult } from './types.js';
import { getV2Fee } from './types.js';

// ═══════════════════════════════════════════════════════════════════════════════
// ABIs (minimal for state reading)
// ═══════════════════════════════════════════════════════════════════════════════

const V2_RESERVES_ABI = [{
  name: 'getReserves',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [
    { name: 'reserve0', type: 'uint112' },
    { name: 'reserve1', type: 'uint112' },
    { name: 'blockTimestampLast', type: 'uint32' },
  ],
}] as const;

const V3_SLOT0_ABI = [{
  name: 'slot0',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [
    { name: 'sqrtPriceX96', type: 'uint160' },
    { name: 'tick', type: 'int24' },
    { name: 'observationIndex', type: 'uint16' },
    { name: 'observationCardinality', type: 'uint16' },
    { name: 'observationCardinalityNext', type: 'uint16' },
    { name: 'feeProtocol', type: 'uint8' },
    { name: 'unlocked', type: 'bool' },
  ],
}] as const;

const V3_LIQUIDITY_ABI = [{
  name: 'liquidity',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [{ type: 'uint128' }],
}] as const;

const ALGEBRA_GLOBALSTATE_ABI = [{
  name: 'globalState',
  type: 'function',
  stateMutability: 'view',
  inputs: [],
  outputs: [
    { name: 'price', type: 'uint160' },
    { name: 'tick', type: 'int24' },
    { name: 'lastFee', type: 'uint16' },
    { name: 'pluginConfig', type: 'uint8' },
    { name: 'communityFee', type: 'uint16' },
    { name: 'unlocked', type: 'bool' },
  ],
}] as const;

// ═══════════════════════════════════════════════════════════════════════════════
// BATCH READING
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Read V2/Solidly pool states in batch
 */
async function readV2Batch(
  client: PublicClient,
  pools: PoolMeta[],
  timestamp: number
): Promise<{ states: V2PoolState[]; failed: Address[] }> {
  if (pools.length === 0) return { states: [], failed: [] };
  
  const contracts = pools.map(pool => ({
    address: pool.address,
    abi: V2_RESERVES_ABI,
    functionName: 'getReserves' as const,
  }));
  
  const results = await client.multicall({
    contracts,
    allowFailure: true,
  });
  
  const states: V2PoolState[] = [];
  const failed: Address[] = [];
  
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i];
    const result = results[i];
    
    if (result.status === 'success') {
      const [reserve0, reserve1] = result.result as [bigint, bigint, number];
      states.push({
        family: pool.stable ? 'solidly' : 'univ2',
        address: pool.address,
        reserve0,
        reserve1,
        fee: pool.fee ?? getV2Fee(pool.dexId, pool.stable),
        timestamp,
      });
    } else {
      failed.push(pool.address);
    }
  }
  
  return { states, failed };
}

/**
 * Read V3 pool states in batch (slot0 + liquidity)
 */
async function readV3Batch(
  client: PublicClient,
  pools: PoolMeta[],
  timestamp: number
): Promise<{ states: V3PoolState[]; failed: Address[] }> {
  if (pools.length === 0) return { states: [], failed: [] };
  
  // Build contracts array: 2 calls per pool (slot0 + liquidity)
  const contracts: Array<{
    address: Address;
    abi: typeof V3_SLOT0_ABI | typeof V3_LIQUIDITY_ABI;
    functionName: 'slot0' | 'liquidity';
  }> = [];
  
  for (const pool of pools) {
    contracts.push({
      address: pool.address,
      abi: V3_SLOT0_ABI,
      functionName: 'slot0',
    });
    contracts.push({
      address: pool.address,
      abi: V3_LIQUIDITY_ABI,
      functionName: 'liquidity',
    });
  }
  
  const results = await client.multicall({
    contracts,
    allowFailure: true,
  });
  
  const states: V3PoolState[] = [];
  const failed: Address[] = [];
  
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i];
    const slot0Result = results[i * 2];
    const liquidityResult = results[i * 2 + 1];
    
    if (slot0Result.status === 'success' && liquidityResult.status === 'success') {
      const slot0 = slot0Result.result as [bigint, number, number, number, number, number, boolean];
      const liquidity = liquidityResult.result as bigint;
      
      states.push({
        family: 'univ3',
        address: pool.address,
        sqrtPriceX96: slot0[0],
        tick: slot0[1],
        liquidity,
        fee: pool.fee ?? 3000, // Default to 0.3% if not specified
        timestamp,
      });
    } else {
      failed.push(pool.address);
    }
  }
  
  return { states, failed };
}

/**
 * Read Algebra pool states in batch (globalState + liquidity)
 */
async function readAlgebraBatch(
  client: PublicClient,
  pools: PoolMeta[],
  timestamp: number
): Promise<{ states: V3PoolState[]; failed: Address[] }> {
  if (pools.length === 0) return { states: [], failed: [] };
  
  // Build contracts array: 2 calls per pool (globalState + liquidity)
  const contracts: Array<{
    address: Address;
    abi: typeof ALGEBRA_GLOBALSTATE_ABI | typeof V3_LIQUIDITY_ABI;
    functionName: 'globalState' | 'liquidity';
  }> = [];
  
  for (const pool of pools) {
    contracts.push({
      address: pool.address,
      abi: ALGEBRA_GLOBALSTATE_ABI,
      functionName: 'globalState',
    });
    contracts.push({
      address: pool.address,
      abi: V3_LIQUIDITY_ABI,
      functionName: 'liquidity',
    });
  }
  
  const results = await client.multicall({
    contracts,
    allowFailure: true,
  });
  
  const states: V3PoolState[] = [];
  const failed: Address[] = [];
  
  for (let i = 0; i < pools.length; i++) {
    const pool = pools[i];
    const globalStateResult = results[i * 2];
    const liquidityResult = results[i * 2 + 1];
    
    if (globalStateResult.status === 'success' && liquidityResult.status === 'success') {
      const globalState = globalStateResult.result as [bigint, number, number, number, number, boolean];
      const liquidity = liquidityResult.result as bigint;
      
      states.push({
        family: 'algebra',
        address: pool.address,
        sqrtPriceX96: globalState[0],
        tick: globalState[1],
        liquidity,
        fee: globalState[2], // Algebra has dynamic fee in globalState
        timestamp,
      });
    } else {
      failed.push(pool.address);
    }
  }
  
  return { states, failed };
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN BATCH READ FUNCTION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Read pool states in batch, grouped by family
 * 
 * @param client - Viem public client
 * @param pools - Array of pool metadata
 * @param batchSize - Max pools per multicall (default 50)
 * @returns BatchReadResult with states map and failed addresses
 */
export async function readPoolStatesBatch(
  client: PublicClient,
  pools: PoolMeta[],
  batchSize: number = 50
): Promise<BatchReadResult> {
  const timestamp = Date.now();
  const states = new Map<Address, PoolState>();
  const allFailed: Address[] = [];
  
  // Group pools by family
  const v2Pools: PoolMeta[] = [];
  const v3Pools: PoolMeta[] = [];
  const algebraPools: PoolMeta[] = [];
  const solidlyPools: PoolMeta[] = [];
  
  for (const pool of pools) {
    switch (pool.family) {
      case 'univ2':
        v2Pools.push(pool);
        break;
      case 'univ3':
        v3Pools.push(pool);
        break;
      case 'algebra':
        algebraPools.push(pool);
        break;
      case 'solidly':
        solidlyPools.push({ ...pool, stable: true });
        break;
    }
  }
  
  // Process all families in PARALLEL for speed
  const allPromises: Promise<{ states: PoolState[]; failed: Address[] }>[] = [];
  
  // V2 batches
  for (let i = 0; i < v2Pools.length; i += batchSize) {
    const batch = v2Pools.slice(i, i + batchSize);
    allPromises.push(readV2Batch(client, batch, timestamp));
  }
  
  // Solidly batches (same ABI as V2)
  for (let i = 0; i < solidlyPools.length; i += batchSize) {
    const batch = solidlyPools.slice(i, i + batchSize);
    allPromises.push(readV2Batch(client, batch, timestamp));
  }
  
  // V3 batches
  for (let i = 0; i < v3Pools.length; i += batchSize) {
    const batch = v3Pools.slice(i, i + batchSize);
    allPromises.push(readV3Batch(client, batch, timestamp));
  }
  
  // Algebra batches
  for (let i = 0; i < algebraPools.length; i += batchSize) {
    const batch = algebraPools.slice(i, i + batchSize);
    allPromises.push(readAlgebraBatch(client, batch, timestamp));
  }
  
  // Execute ALL batches in parallel
  const results = await Promise.all(allPromises);
  
  // Aggregate results
  for (const { states: batchStates, failed } of results) {
    for (const state of batchStates) {
      states.set(state.address, state);
    }
    allFailed.push(...failed);
  }
  
  return { states, failed: allFailed, timestamp };
}

/**
 * Estimate CU cost for batch read
 * Based on Alchemy CU costs:
 * - eth_call: 26 CU (multicall uses single eth_call)
 * - Additional ~2 CU per contract in multicall
 */
export function estimateBatchCU(poolCount: number, batchSize: number = 50): number {
  // Each batch is one eth_call (26 CU) + ~2 CU per pool
  const batchCount = Math.ceil(poolCount / batchSize);
  const baseCU = batchCount * 26;
  const perPoolCU = poolCount * 2;
  return baseCU + perPoolCU;
}

