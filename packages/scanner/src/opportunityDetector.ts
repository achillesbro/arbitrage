/**
 * Opportunity Detector
 * 
 * Compares prices across venues to find arbitrage opportunities.
 * Handles three arb types:
 * - Core↔Core: Different quote tokens (HYPE/USDC vs HYPE/USDH)
 * - Core↔EVM: Buy on one, sell on other (with bridge)
 * - EVM↔EVM: Two DEX pools (atomic via contract)
 */

import type { Address } from "viem";
import type { PriceFeed } from "./priceFeed.js";
import type { PoolIndex } from "./poolIndex.js";
import type {
  ArbOpportunity,
  ArbType,
  Venue,
  CoreVenue,
  EvmVenue,
  NormalizedPrice,
  ScannerConfig,
  ScannerEvent,
  ScannerEventHandler,
} from "./types.js";

// ═══════════════════════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Default costs for arbitrage legs
 */
const DEFAULT_COSTS = {
  coreTradeFee: 0,            // Core has no explicit fee (spread included)
  evmV2Fee: 30,               // 0.3% for UniV2
  evmV3Fee: 30,               // Varies by pool (500, 3000, 10000)
  bridgeFee: 0,               // Bridge is free, but has delay
  evmGasCost: 0.05,           // ~$0.05 per swap at 1 gwei
};

// ═══════════════════════════════════════════════════════════════════════════════
// OPPORTUNITY DETECTOR CLASS
// ═══════════════════════════════════════════════════════════════════════════════

export interface OpportunityDetectorOptions {
  priceFeed: PriceFeed;
  poolIndex: PoolIndex;
  config?: Partial<ScannerConfig>;
}

export class OpportunityDetector {
  private priceFeed: PriceFeed;
  private poolIndex: PoolIndex;
  private config: ScannerConfig;
  private eventHandlers: ScannerEventHandler[] = [];
  
  // Track active opportunities
  private activeOpportunities = new Map<string, ArbOpportunity>();
  private opportunityIdCounter = 0;
  
  constructor(opts: OpportunityDetectorOptions) {
    this.priceFeed = opts.priceFeed;
    this.poolIndex = opts.poolIndex;
    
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
  // EVENT HANDLING
  // ─────────────────────────────────────────────────────────────────────────────
  
  onEvent(handler: ScannerEventHandler): void {
    this.eventHandlers.push(handler);
  }
  
  private emit(event: ScannerEvent): void {
    for (const handler of this.eventHandlers) {
      try {
        handler(event);
      } catch (e) {
        console.warn("[OpportunityDetector] Event handler error:", e);
      }
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // OPPORTUNITY IDENTIFICATION
  // ─────────────────────────────────────────────────────────────────────────────
  
  private generateId(): string {
    return `arb_${Date.now()}_${++this.opportunityIdCounter}`;
  }
  
  /**
   * Scan for all arbitrage opportunities for a token
   */
  async scanToken(tokenSymbol: string): Promise<ArbOpportunity[]> {
    const opportunities: ArbOpportunity[] = [];
    
    // Get all prices
    const { core, evm, normalized } = await this.priceFeed.getAllPrices(tokenSymbol);
    
    // Check Core↔Core arbs
    const coreCoreoOps = await this.findCoreCoreArbs(tokenSymbol, normalized);
    opportunities.push(...coreCoreoOps);
    
    // Check Core↔EVM arbs
    const coreEvmOps = await this.findCoreEvmArbs(tokenSymbol, normalized);
    opportunities.push(...coreEvmOps);
    
    // Check EVM↔EVM arbs
    const evmEvmOps = await this.findEvmEvmArbs(tokenSymbol, normalized);
    opportunities.push(...evmEvmOps);
    
    // Filter by minimum profit
    const profitable = opportunities.filter(op => 
      op.netProfitBps >= this.config.minProfitBps &&
      op.estimatedProfitUsd >= this.config.minProfitUsd
    );
    
    // Emit events for new opportunities
    for (const op of profitable) {
      const existing = this.activeOpportunities.get(op.id);
      if (!existing) {
        this.emit({ type: "opportunity_found", opportunity: op });
      }
      this.activeOpportunities.set(op.id, op);
    }
    
    return profitable;
  }
  
  /**
   * Find Core↔Core arbitrage opportunities
   * Example: Buy HYPE with USDC, sell HYPE for USDH
   */
  private async findCoreCoreArbs(
    tokenSymbol: string,
    prices: NormalizedPrice[]
  ): Promise<ArbOpportunity[]> {
    const opportunities: ArbOpportunity[] = [];
    
    // Get all Core venues for this token
    const coreVenues = this.poolIndex.getCoreVenuesForBase(tokenSymbol);
    if (coreVenues.length < 2) return opportunities;
    
    // Get Core prices only
    const corePrices = prices.filter(p => p.venue.type === "core");
    
    // Compare all pairs
    for (let i = 0; i < corePrices.length; i++) {
      for (let j = i + 1; j < corePrices.length; j++) {
        const p1 = corePrices[i];
        const p2 = corePrices[j];
        
        // Skip if same quote token
        const v1 = p1.venue as CoreVenue;
        const v2 = p2.venue as CoreVenue;
        if (v1.quoteSym === v2.quoteSym) continue;
        
        // Check both directions
        // Direction 1: Buy at p1 (lower ask), sell at p2 (higher bid)
        if (p1.askPriceUsd && p2.bidPriceUsd && p2.bidPriceUsd > p1.askPriceUsd) {
          const op = this.createCoreCoreoOp(tokenSymbol, p1, p2, "buy_p1_sell_p2");
          if (op) opportunities.push(op);
        }
        
        // Direction 2: Buy at p2 (lower ask), sell at p1 (higher bid)
        if (p2.askPriceUsd && p1.bidPriceUsd && p1.bidPriceUsd > p2.askPriceUsd) {
          const op = this.createCoreCoreoOp(tokenSymbol, p2, p1, "buy_p2_sell_p1");
          if (op) opportunities.push(op);
        }
      }
    }
    
    return opportunities;
  }
  
  private createCoreCoreoOp(
    tokenSymbol: string,
    buyPrice: NormalizedPrice,
    sellPrice: NormalizedPrice,
    direction: string
  ): ArbOpportunity | null {
    const buyVenue = buyPrice.venue as CoreVenue;
    const sellVenue = sellPrice.venue as CoreVenue;
    
    const buyPx = buyPrice.askPriceUsd!;
    const sellPx = sellPrice.bidPriceUsd!;
    
    // Calculate spread
    const spreadBps = ((sellPx - buyPx) / buyPx) * 10000;
    
    // Costs: Core spread on both legs
    const buyCost = this.config.coreSpreadBps;
    const sellCost = this.config.coreSpreadBps;
    const totalCostBps = buyCost + sellCost;
    
    // Net profit
    const netProfitBps = spreadBps - totalCostBps;
    
    // Estimated profit for reference size
    const refSize = this.config.referenceSizeUsd;
    const estimatedProfitUsd = refSize * (netProfitBps / 10000);
    
    return {
      id: this.generateId(),
      type: "core_core",
      baseSymbol: tokenSymbol,
      buyVenue,
      buyPrice: buyPx,
      buyQuoteSymbol: buyVenue.quoteSym,
      sellVenue,
      sellPrice: sellPx,
      sellQuoteSymbol: sellVenue.quoteSym,
      spreadBps,
      netProfitBps,
      estimatedProfitUsd,
      maxSizeUsd: this.config.maxSizeUsd, // Would need liquidity check
      buyFeeBps: 0,
      sellFeeBps: 0,
      buySlippageBps: buyCost,
      sellSlippageBps: sellCost,
      timestamp: Date.now(),
      confidence: "high", // Core prices are reliable
    };
  }
  
  /**
   * Find Core↔EVM arbitrage opportunities
   * Example: Buy on Core, bridge, sell on DEX (or vice versa)
   */
  private async findCoreEvmArbs(
    tokenSymbol: string,
    prices: NormalizedPrice[]
  ): Promise<ArbOpportunity[]> {
    const opportunities: ArbOpportunity[] = [];
    
    // Check if token is bridgeable
    const arbInfo = this.poolIndex.isArbitrageable(tokenSymbol);
    if (!arbInfo.bridge) return opportunities;
    
    // Separate Core and EVM prices
    const corePrices = prices.filter(p => p.venue.type === "core");
    const evmPrices = prices.filter(p => p.venue.type === "evm");
    
    if (corePrices.length === 0 || evmPrices.length === 0) return opportunities;
    
    // Check all Core vs EVM pairs
    for (const corePrice of corePrices) {
      for (const evmPrice of evmPrices) {
        // Direction 1: Buy on Core, sell on EVM
        if (corePrice.askPriceUsd && evmPrice.bidPriceUsd && evmPrice.bidPriceUsd > corePrice.askPriceUsd) {
          const op = this.createCoreEvmOp(tokenSymbol, corePrice, evmPrice, "buy_core_sell_evm");
          if (op) opportunities.push(op);
        }
        
        // Direction 2: Buy on EVM, sell on Core
        if (evmPrice.askPriceUsd && corePrice.bidPriceUsd && corePrice.bidPriceUsd > evmPrice.askPriceUsd) {
          const op = this.createCoreEvmOp(tokenSymbol, evmPrice, corePrice, "buy_evm_sell_core");
          if (op) opportunities.push(op);
        }
      }
    }
    
    return opportunities;
  }
  
  private createCoreEvmOp(
    tokenSymbol: string,
    buyPrice: NormalizedPrice,
    sellPrice: NormalizedPrice,
    direction: "buy_core_sell_evm" | "buy_evm_sell_core"
  ): ArbOpportunity | null {
    const buyVenue = buyPrice.venue;
    const sellVenue = sellPrice.venue;
    
    const buyPx = buyPrice.askPriceUsd!;
    const sellPx = sellPrice.bidPriceUsd!;
    
    // Calculate spread
    const spreadBps = ((sellPx - buyPx) / buyPx) * 10000;
    
    // Costs
    const isCoreBuy = buyVenue.type === "core";
    const buyCostBps = isCoreBuy ? this.config.coreSpreadBps : this.config.evmSlippageBps;
    const sellCostBps = isCoreBuy ? this.config.evmSlippageBps : this.config.coreSpreadBps;
    
    // Bridge cost (in bps of reference size)
    const bridgeCostBps = (this.config.bridgeFeeUsd / this.config.referenceSizeUsd) * 10000;
    
    // Gas cost for EVM leg
    const gasCostBps = (DEFAULT_COSTS.evmGasCost / this.config.referenceSizeUsd) * 10000;
    
    const totalCostBps = buyCostBps + sellCostBps + bridgeCostBps + gasCostBps;
    
    // Net profit
    const netProfitBps = spreadBps - totalCostBps;
    
    // Estimated profit
    const refSize = this.config.referenceSizeUsd;
    const estimatedProfitUsd = refSize * (netProfitBps / 10000);
    
    // Determine quote symbols
    const buyQuoteSym = buyVenue.type === "core" 
      ? (buyVenue as CoreVenue).quoteSym 
      : this.getEvmQuoteSymbol(buyVenue as EvmVenue, tokenSymbol);
    const sellQuoteSym = sellVenue.type === "core"
      ? (sellVenue as CoreVenue).quoteSym
      : this.getEvmQuoteSymbol(sellVenue as EvmVenue, tokenSymbol);
    
    return {
      id: this.generateId(),
      type: "core_evm",
      baseSymbol: tokenSymbol,
      buyVenue,
      buyPrice: buyPx,
      buyQuoteSymbol: buyQuoteSym,
      sellVenue,
      sellPrice: sellPx,
      sellQuoteSymbol: sellQuoteSym,
      spreadBps,
      netProfitBps,
      estimatedProfitUsd,
      maxSizeUsd: this.config.maxSizeUsd,
      buyFeeBps: 0,
      sellFeeBps: 0,
      buySlippageBps: buyCostBps,
      sellSlippageBps: sellCostBps,
      gasCostUsd: DEFAULT_COSTS.evmGasCost,
      bridgeCostUsd: this.config.bridgeFeeUsd,
      timestamp: Date.now(),
      confidence: "medium", // Bridge adds uncertainty
    };
  }
  
  /**
   * Find EVM↔EVM arbitrage opportunities
   * Example: Buy on HyperSwap V3, sell on Ramses (atomic via contract)
   */
  private async findEvmEvmArbs(
    tokenSymbol: string,
    prices: NormalizedPrice[]
  ): Promise<ArbOpportunity[]> {
    const opportunities: ArbOpportunity[] = [];
    
    // Get EVM prices only
    const evmPrices = prices.filter(p => p.venue.type === "evm");
    if (evmPrices.length < 2) return opportunities;
    
    // Compare all pairs
    for (let i = 0; i < evmPrices.length; i++) {
      for (let j = i + 1; j < evmPrices.length; j++) {
        const p1 = evmPrices[i];
        const p2 = evmPrices[j];
        
        const v1 = p1.venue as EvmVenue;
        const v2 = p2.venue as EvmVenue;
        
        // Skip if same pool
        if (v1.pool.toLowerCase() === v2.pool.toLowerCase()) continue;
        
        // Check both directions
        // Direction 1: Buy at p1 (lower ask), sell at p2 (higher bid)
        if (p1.askPriceUsd && p2.bidPriceUsd && p2.bidPriceUsd > p1.askPriceUsd) {
          const op = this.createEvmEvmOp(tokenSymbol, p1, p2, "buy_p1_sell_p2");
          if (op) opportunities.push(op);
        }
        
        // Direction 2: Buy at p2 (lower ask), sell at p1 (higher bid)
        if (p2.askPriceUsd && p1.bidPriceUsd && p1.bidPriceUsd > p2.askPriceUsd) {
          const op = this.createEvmEvmOp(tokenSymbol, p2, p1, "buy_p2_sell_p1");
          if (op) opportunities.push(op);
        }
      }
    }
    
    return opportunities;
  }
  
  private createEvmEvmOp(
    tokenSymbol: string,
    buyPrice: NormalizedPrice,
    sellPrice: NormalizedPrice,
    direction: string
  ): ArbOpportunity | null {
    const buyVenue = buyPrice.venue as EvmVenue;
    const sellVenue = sellPrice.venue as EvmVenue;
    
    const buyPx = buyPrice.askPriceUsd!;
    const sellPx = sellPrice.bidPriceUsd!;
    
    // Calculate spread
    const spreadBps = ((sellPx - buyPx) / buyPx) * 10000;
    
    // Costs: EVM fees + slippage + gas for both legs
    const buyFeeBps = buyVenue.fee ? buyVenue.fee / 100 : DEFAULT_COSTS.evmV2Fee / 100;
    const sellFeeBps = sellVenue.fee ? sellVenue.fee / 100 : DEFAULT_COSTS.evmV2Fee / 100;
    const slippageBps = this.config.evmSlippageBps;
    
    // Gas cost for atomic arb (one tx with two swaps)
    const gasCostUsd = DEFAULT_COSTS.evmGasCost * 2; // ~2 swaps
    const gasCostBps = (gasCostUsd / this.config.referenceSizeUsd) * 10000;
    
    const totalCostBps = buyFeeBps + sellFeeBps + slippageBps * 2 + gasCostBps;
    
    // Net profit
    const netProfitBps = spreadBps - totalCostBps;
    
    // Estimated profit
    const refSize = this.config.referenceSizeUsd;
    const estimatedProfitUsd = refSize * (netProfitBps / 10000);
    
    return {
      id: this.generateId(),
      type: "evm_evm",
      baseSymbol: tokenSymbol,
      buyVenue,
      buyPrice: buyPx,
      buyQuoteSymbol: this.getEvmQuoteSymbol(buyVenue, tokenSymbol),
      sellVenue,
      sellPrice: sellPx,
      sellQuoteSymbol: this.getEvmQuoteSymbol(sellVenue, tokenSymbol),
      spreadBps,
      netProfitBps,
      estimatedProfitUsd,
      maxSizeUsd: this.config.maxSizeUsd,
      buyFeeBps,
      sellFeeBps,
      buySlippageBps: slippageBps,
      sellSlippageBps: slippageBps,
      gasCostUsd,
      timestamp: Date.now(),
      confidence: "high", // Atomic execution = reliable
    };
  }
  
  private getEvmQuoteSymbol(venue: EvmVenue, baseSymbol: string): string {
    // Determine which token is the quote
    const isToken0Base = venue.token0Symbol === baseSymbol;
    return (isToken0Base ? venue.token1Symbol : venue.token0Symbol) ?? "UNKNOWN";
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // FULL SCAN
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Scan all tokens for arbitrage opportunities
   */
  async scanAll(): Promise<ArbOpportunity[]> {
    const startTime = Date.now();
    const allOpportunities: ArbOpportunity[] = [];
    
    // Get bridgeable tokens (most interesting for arbs)
    const bridgeableTokens = this.poolIndex.getBridgeableTokens();
    
    // Also get tokens with multiple venues
    const allTokens = this.poolIndex.getAllTokens();
    const multiVenueTokens = allTokens.filter(t => {
      const arbInfo = this.poolIndex.isArbitrageable(t.symbol);
      return arbInfo.core || arbInfo.evm || arbInfo.bridge;
    });
    
    // Combine and dedupe
    const tokenSymbols = new Set([
      ...bridgeableTokens.map(t => t.symbol),
      ...multiVenueTokens.map(t => t.symbol),
    ]);
    
    // Scan each token
    for (const symbol of tokenSymbols) {
      try {
        const ops = await this.scanToken(symbol);
        allOpportunities.push(...ops);
      } catch (e) {
        console.warn(`[OpportunityDetector] Scan failed for ${symbol}:`, e);
      }
    }
    
    // Emit scan complete event
    const duration = Date.now() - startTime;
    this.emit({
      type: "scan_complete",
      opportunities: allOpportunities.length,
      duration,
    });
    
    return allOpportunities;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // OPPORTUNITY MANAGEMENT
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get currently active opportunities
   */
  getActiveOpportunities(): ArbOpportunity[] {
    return [...this.activeOpportunities.values()];
  }
  
  /**
   * Get best opportunity by net profit
   */
  getBestOpportunity(): ArbOpportunity | null {
    let best: ArbOpportunity | null = null;
    
    for (const op of this.activeOpportunities.values()) {
      if (!best || op.netProfitBps > best.netProfitBps) {
        best = op;
      }
    }
    
    return best;
  }
  
  /**
   * Clear expired opportunities
   */
  clearExpired(maxAgeMs: number = 5000): number {
    const now = Date.now();
    let cleared = 0;
    
    for (const [id, op] of this.activeOpportunities.entries()) {
      if (now - op.timestamp > maxAgeMs) {
        this.activeOpportunities.delete(id);
        this.emit({ type: "opportunity_expired", id });
        cleared++;
      }
    }
    
    return cleared;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

export { DEFAULT_COSTS };

