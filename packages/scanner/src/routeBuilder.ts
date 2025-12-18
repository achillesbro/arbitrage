/**
 * Route Builder
 * 
 * Converts arbitrage opportunities into executable routes.
 * Creates the specific legs needed for each arb type:
 * - Core↔Core: Two Core IOC orders
 * - Core↔EVM: Core order + bridge + EVM swap
 * - EVM↔EVM: Atomic contract call with encoded swaps
 */

import type { Address } from "viem";
import { parseUnits } from "viem";
import { getProfileByKey, ROUTER_PROFILES } from "@amm-arb-bot/core";
import type { PoolIndex } from "./poolIndex.js";
import type {
  ArbOpportunity,
  ArbRoute,
  RouteLeg,
  CoreOrderLeg,
  EvmSwapLeg,
  BridgeLeg,
  CoreVenue,
  EvmVenue,
  ScannerConfig,
} from "./types.js";

// ═══════════════════════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Default slippage tolerance
 */
const DEFAULT_SLIPPAGE_BPS = 100; // 1%

/**
 * Default order aggression (price adjustment)
 */
const DEFAULT_AGGRESSION_BPS = 10; // 0.1%

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTE BUILDER CLASS
// ═══════════════════════════════════════════════════════════════════════════════

export interface RouteBuilderOptions {
  poolIndex: PoolIndex;
  arbContractAddress?: Address;
  config?: Partial<ScannerConfig>;
}

export class RouteBuilder {
  private poolIndex: PoolIndex;
  private arbContractAddress?: Address;
  private config: ScannerConfig;
  
  constructor(opts: RouteBuilderOptions) {
    this.poolIndex = opts.poolIndex;
    this.arbContractAddress = opts.arbContractAddress;
    
    // Merge config with defaults
    this.config = {
      minProfitBps: 10,
      minProfitUsd: 1,
      minLiquidityUsd: 100,
      referenceSizeUsd: 100,
      maxSizeUsd: 10000,
      coreSpreadBps: 10,
      evmSlippageBps: 50,
      evmGasGwei: 1,
      bridgeFeeUsd: 0.5,
      enabledVenues: ["core", "evm"],
      quoteBatchSize: 10,
      scanIntervalMs: 1000,
      ...opts.config,
    };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // MAIN ROUTE BUILDING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Build executable route from opportunity
   */
  buildRoute(opportunity: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    switch (opportunity.type) {
      case "core_core":
        return this.buildCoreCoreRoute(opportunity, sizeUsd);
      case "core_evm":
        return this.buildCoreEvmRoute(opportunity, sizeUsd);
      case "evm_evm":
        return this.buildEvmEvmRoute(opportunity, sizeUsd);
      default:
        console.warn(`[RouteBuilder] Unknown opportunity type: ${opportunity.type}`);
        return null;
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // CORE↔CORE ROUTE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Build route for Core↔Core arbitrage
   * Two sequential IOC orders on different pairs
   */
  private buildCoreCoreRoute(op: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    const buyVenue = op.buyVenue as CoreVenue;
    const sellVenue = op.sellVenue as CoreVenue;
    
    // Calculate sizes
    const baseSize = sizeUsd / op.buyPrice; // Amount of base token to buy
    
    // Leg 1: Buy base with buyQuote
    const buyLeg: CoreOrderLeg = {
      type: "core_order",
      pairIndex: buyVenue.pairIndex,
      assetId: buyVenue.assetId,
      side: "buy",
      baseSym: op.baseSymbol,
      quoteSym: buyVenue.quoteSym,
      limitPx: op.buyPrice * (1 + DEFAULT_AGGRESSION_BPS / 10000), // Slightly above ask
      sz: baseSize,
      szDecimals: buyVenue.baseDecimals,
    };
    
    // Leg 2: Sell base for sellQuote
    const sellLeg: CoreOrderLeg = {
      type: "core_order",
      pairIndex: sellVenue.pairIndex,
      assetId: sellVenue.assetId,
      side: "sell",
      baseSym: op.baseSymbol,
      quoteSym: sellVenue.quoteSym,
      limitPx: op.sellPrice * (1 - DEFAULT_AGGRESSION_BPS / 10000), // Slightly below bid
      sz: baseSize,
      szDecimals: sellVenue.baseDecimals,
    };
    
    return {
      opportunity: op,
      legs: [buyLeg, sellLeg],
      isAtomic: false, // Core orders are not atomic
    };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // CORE↔EVM ROUTE
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Build route for Core↔EVM arbitrage
   * Core order + bridge + EVM swap (or reverse)
   */
  private buildCoreEvmRoute(op: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    const isBuyOnCore = op.buyVenue.type === "core";
    
    if (isBuyOnCore) {
      // Buy on Core → Bridge to EVM → Sell on EVM
      return this.buildBuyCoreRouteCore(op, sizeUsd);
    } else {
      // Buy on EVM → Bridge to Core → Sell on Core
      return this.buildBuyEvmSellCore(op, sizeUsd);
    }
  }
  
  private buildBuyCoreRouteCore(op: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    const coreVenue = op.buyVenue as CoreVenue;
    const evmVenue = op.sellVenue as EvmVenue;
    
    // Calculate sizes
    const baseSize = sizeUsd / op.buyPrice;
    
    // Get token info for bridge
    const token = this.poolIndex.getToken(op.baseSymbol);
    if (!token?.evmAddress) {
      console.warn(`[RouteBuilder] Token ${op.baseSymbol} not bridgeable`);
      return null;
    }
    
    // Leg 1: Buy on Core
    const buyLeg: CoreOrderLeg = {
      type: "core_order",
      pairIndex: coreVenue.pairIndex,
      assetId: coreVenue.assetId,
      side: "buy",
      baseSym: op.baseSymbol,
      quoteSym: coreVenue.quoteSym,
      limitPx: op.buyPrice * (1 + DEFAULT_AGGRESSION_BPS / 10000),
      sz: baseSize,
      szDecimals: coreVenue.baseDecimals,
    };
    
    // Leg 2: Bridge Core → EVM
    const bridgeLeg: BridgeLeg = {
      type: "bridge",
      direction: "core_to_evm",
      tokenSymbol: op.baseSymbol,
      amountHuman: baseSize.toFixed(6),
    };
    
    // Leg 3: Sell on EVM
    const sellLeg = this.buildEvmSwapLeg(evmVenue, op.baseSymbol, "sell", baseSize);
    if (!sellLeg) return null;
    
    return {
      opportunity: op,
      legs: [buyLeg, bridgeLeg, sellLeg],
      isAtomic: false, // Bridge breaks atomicity
    };
  }
  
  private buildBuyEvmSellCore(op: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    const evmVenue = op.buyVenue as EvmVenue;
    const coreVenue = op.sellVenue as CoreVenue;
    
    // Calculate sizes
    const baseSize = sizeUsd / op.buyPrice;
    
    // Get token info for bridge
    const token = this.poolIndex.getToken(op.baseSymbol);
    if (!token?.evmAddress) {
      console.warn(`[RouteBuilder] Token ${op.baseSymbol} not bridgeable`);
      return null;
    }
    
    // Leg 1: Buy on EVM
    const buyLeg = this.buildEvmSwapLeg(evmVenue, op.baseSymbol, "buy", baseSize);
    if (!buyLeg) return null;
    
    // Leg 2: Bridge EVM → Core
    const bridgeLeg: BridgeLeg = {
      type: "bridge",
      direction: "evm_to_core",
      tokenSymbol: op.baseSymbol,
      evmToken: token.evmAddress,
      amountHuman: baseSize.toFixed(6),
    };
    
    // Leg 3: Sell on Core
    const sellLeg: CoreOrderLeg = {
      type: "core_order",
      pairIndex: coreVenue.pairIndex,
      assetId: coreVenue.assetId,
      side: "sell",
      baseSym: op.baseSymbol,
      quoteSym: coreVenue.quoteSym,
      limitPx: op.sellPrice * (1 - DEFAULT_AGGRESSION_BPS / 10000),
      sz: baseSize,
      szDecimals: coreVenue.baseDecimals,
    };
    
    return {
      opportunity: op,
      legs: [buyLeg, bridgeLeg, sellLeg],
      isAtomic: false,
    };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // EVM↔EVM ROUTE (ATOMIC)
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Build route for EVM↔EVM arbitrage
   * Single atomic transaction via arb contract
   */
  private buildEvmEvmRoute(op: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    if (!this.arbContractAddress) {
      console.warn(`[RouteBuilder] Arb contract address not configured`);
      return null;
    }
    
    const buyVenue = op.buyVenue as EvmVenue;
    const sellVenue = op.sellVenue as EvmVenue;
    
    // Calculate sizes
    const baseSize = sizeUsd / op.buyPrice;
    
    // Get token info
    const token = this.poolIndex.getToken(op.baseSymbol);
    if (!token?.evmAddress) {
      console.warn(`[RouteBuilder] Token ${op.baseSymbol} has no EVM address`);
      return null;
    }
    
    // Build swap legs for arb contract
    const buyLeg = this.buildEvmSwapLeg(buyVenue, op.baseSymbol, "buy", baseSize);
    const sellLeg = this.buildEvmSwapLeg(sellVenue, op.baseSymbol, "sell", baseSize);
    
    if (!buyLeg || !sellLeg) return null;
    
    // Override recipients to arb contract
    buyLeg.amountOutMin = 0n; // Let contract handle min profit check
    
    // Determine profit token (usually the input token for circular arbs)
    const profitToken = this.getQuoteToken(buyVenue, op.baseSymbol);
    
    // Calculate minimum profit
    const minProfitBps = Math.max(op.netProfitBps - 10, 0); // 10 bps buffer
    const inputAmount = Number(buyLeg.amountIn);
    const minProfit = BigInt(Math.floor(inputAmount * (minProfitBps / 10000)));
    
    return {
      opportunity: op,
      legs: [buyLeg, sellLeg],
      isAtomic: true,
      arbContractAddress: this.arbContractAddress,
      profitToken,
      minProfit,
    };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // HELPER METHODS
  // ─────────────────────────────────────────────────────────────────────────────
  
  private buildEvmSwapLeg(
    venue: EvmVenue,
    baseSymbol: string,
    side: "buy" | "sell",
    baseSize: number
  ): EvmSwapLeg | null {
    // Get profile for router address
    const profile = ROUTER_PROFILES.find(p => p.key === venue.dexKey);
    if (!profile) {
      console.warn(`[RouteBuilder] No profile for DEX: ${venue.dexKey}`);
      return null;
    }
    
    // Determine tokens
    const isToken0Base = venue.token0Symbol === baseSymbol;
    const baseToken = isToken0Base ? venue.token0 : venue.token1;
    const quoteToken = isToken0Base ? venue.token1 : venue.token0;
    const baseDecimals = isToken0Base ? venue.token0Decimals : venue.token1Decimals;
    const quoteDecimals = isToken0Base ? venue.token1Decimals : venue.token0Decimals;
    
    // Calculate amounts
    const tokenIn = side === "buy" ? quoteToken : baseToken;
    const tokenOut = side === "buy" ? baseToken : quoteToken;
    const decimalsIn = side === "buy" ? quoteDecimals : baseDecimals;
    const decimalsOut = side === "buy" ? baseDecimals : quoteDecimals;
    
    // Estimate amountIn
    let amountIn: bigint;
    if (side === "buy") {
      // Buying base - need to estimate quote amount
      // This is approximate - real quote comes from adapter
      const quoteAmount = baseSize * 10; // Placeholder estimate
      amountIn = parseUnits(quoteAmount.toFixed(decimalsIn), decimalsIn);
    } else {
      // Selling base
      amountIn = parseUnits(baseSize.toFixed(decimalsIn), decimalsIn);
    }
    
    // Calculate minimum output with slippage
    const slippageFactor = 1 - (this.config.evmSlippageBps / 10000);
    const estimatedOut = side === "buy" ? baseSize : baseSize * 10; // Placeholder
    const amountOutMin = parseUnits(
      (estimatedOut * slippageFactor).toFixed(decimalsOut),
      decimalsOut
    );
    
    return {
      type: "evm_swap",
      pool: venue.pool,
      router: profile.router,
      dexKey: venue.dexKey,
      tokenIn,
      tokenOut,
      amountIn,
      amountOutMin,
      fee: venue.fee,
      tickSpacing: venue.tickSpacing,
      stable: venue.stable,
    };
  }
  
  private getQuoteToken(venue: EvmVenue, baseSymbol: string): Address {
    const isToken0Base = venue.token0Symbol === baseSymbol;
    return isToken0Base ? venue.token1 : venue.token0;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // ROUTE VALIDATION
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Validate that a route is executable
   */
  validateRoute(route: ArbRoute): { valid: boolean; errors: string[] } {
    const errors: string[] = [];
    
    // Check legs exist
    if (route.legs.length === 0) {
      errors.push("Route has no legs");
    }
    
    // Check atomic routes have arb contract
    if (route.isAtomic && !route.arbContractAddress) {
      errors.push("Atomic route missing arb contract address");
    }
    
    // Validate each leg
    for (let i = 0; i < route.legs.length; i++) {
      const leg = route.legs[i];
      const legErrors = this.validateLeg(leg, i);
      errors.push(...legErrors);
    }
    
    return {
      valid: errors.length === 0,
      errors,
    };
  }
  
  private validateLeg(leg: RouteLeg, index: number): string[] {
    const errors: string[] = [];
    const prefix = `Leg ${index + 1}`;
    
    switch (leg.type) {
      case "core_order":
        if (leg.sz <= 0) errors.push(`${prefix}: Invalid size`);
        if (leg.limitPx <= 0) errors.push(`${prefix}: Invalid limit price`);
        if (leg.assetId < 10000) errors.push(`${prefix}: Invalid asset ID`);
        break;
        
      case "evm_swap":
        if (leg.amountIn <= 0n) errors.push(`${prefix}: Invalid amountIn`);
        if (!leg.router) errors.push(`${prefix}: Missing router`);
        if (!leg.pool) errors.push(`${prefix}: Missing pool`);
        break;
        
      case "bridge":
        if (!leg.tokenSymbol) errors.push(`${prefix}: Missing token symbol`);
        if (parseFloat(leg.amountHuman) <= 0) errors.push(`${prefix}: Invalid amount`);
        break;
    }
    
    return errors;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

export { DEFAULT_SLIPPAGE_BPS, DEFAULT_AGGRESSION_BPS };

