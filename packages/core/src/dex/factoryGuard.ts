import type { PublicClient, Address } from 'viem';
import IUniswapV2Factory from '../abi/IUniswapV2Factory.json';
import IUniswapV3Factory from '../abi/IUniswapV3Factory.json';
import IAlgebraPool from '../abi/IAlgebraPool.json';
import { rl, done } from './io.js';

export async function validateUniV2Factory(
  publicClient: PublicClient,
  factory: Address,
  pool: Address,
  token0: Address,
  token1: Address
): Promise<void> {
  await rl();
  try {
    const expectedPool = await publicClient.readContract({
      address: factory,
      abi: IUniswapV2Factory as any,
      functionName: 'getPair',
      args: [token0, token1]
    }) as Address;
    done();
    
    if (expectedPool.toLowerCase() !== pool.toLowerCase()) {
      throw new Error(`factory_mismatch: expected pool ${expectedPool} for factory ${factory}, got ${pool}`);
    }
  } catch (e) {
    done();
    throw e;
  }
}

export async function validateUniV3Factory(
  publicClient: PublicClient,
  factory: Address,
  pool: Address,
  token0: Address,
  token1: Address,
  fee: number
): Promise<void> {
  await rl();
  try {
    const expectedPool = await publicClient.readContract({
      address: factory,
      abi: IUniswapV3Factory as any,
      functionName: 'getPool',
      args: [token0, token1, fee]
    }) as Address;
    done();
    
    if (expectedPool.toLowerCase() !== pool.toLowerCase()) {
      throw new Error(`factory_mismatch: expected pool ${expectedPool} for factory ${factory}, got ${pool}`);
    }
  } catch (e) {
    done();
    throw e;
  }
}

export async function validateUniV3TickFactory(
  publicClient: PublicClient,
  factory: Address,
  pool: Address,
  token0: Address,
  token1: Address,
  tickSpacing: number
): Promise<void> {
  await rl();
  try {
    const expectedPool = await publicClient.readContract({
      address: factory,
      abi: IUniswapV3Factory as any,
      functionName: 'getPool',
      args: [token0, token1, tickSpacing]
    }) as Address;
    done();
    
    if (expectedPool.toLowerCase() !== pool.toLowerCase()) {
      throw new Error(`factory_mismatch: expected pool ${expectedPool} for factory ${factory}, got ${pool}`);
    }
  } catch (e) {
    done();
    throw e;
  }
}

export async function validateAlgebraFactory(
  publicClient: PublicClient,
  factory: Address,
  pool: Address,
  token0: Address,
  token1: Address
): Promise<void> {
  await rl();
  try {
    const expectedPool = await publicClient.readContract({
      address: factory,
      abi: IAlgebraPool as any, // Algebra factory uses similar interface
      functionName: 'poolByPair',
      args: [token0, token1]
    }) as Address;
    done();
    
    if (expectedPool.toLowerCase() !== pool.toLowerCase()) {
      throw new Error(`factory_mismatch: expected pool ${expectedPool} for factory ${factory}, got ${pool}`);
    }
  } catch (e) {
    done();
    // Try alternative method name
    try {
      await rl();
      const expectedPool = await publicClient.readContract({
        address: factory,
        abi: IUniswapV2Factory as any, // Some Algebra factories use getPair
        functionName: 'getPair',
        args: [token0, token1]
      }) as Address;
      done();
      
      if (expectedPool.toLowerCase() !== pool.toLowerCase()) {
        throw new Error(`factory_mismatch: expected pool ${expectedPool} for factory ${factory}, got ${pool}`);
      }
    } catch (e2) {
      throw new Error(`factory_mismatch: could not validate pool ${pool} for factory ${factory}`);
    }
  }
}
