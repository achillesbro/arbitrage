/**
 * Arbitrage Scanner
 * 
 * Main entry point for the scanner package.
 * Provides a unified Scanner class that combines:
 * - PoolIndex: Enumerate and track trading venues
 * - PriceFeed: Fetch and normalize prices
 * - OpportunityDetector: Find arbitrage opportunities
 * - RouteBuilder: Create executable routes
 */

import type { Address, PublicClient, WalletClient } from "viem";
import type { TokenRegistry, DaemonClient } from "@arb/hypercore";
import { PoolIndex, type PoolIndexOptions } from "./poolIndex.js";
import { PriceFeed, type PriceFeedOptions } from "./priceFeed.js";
import { OpportunityDetector, type OpportunityDetectorOptions } from "./opportunityDetector.js";
import { RouteBuilder, type RouteBuilderOptions } from "./routeBuilder.js";
import type {
  ArbOpportunity,
  ArbRoute,
  ScannerConfig,
  ScannerEvent,
  ScannerEventHandler,
  DEFAULT_SCANNER_CONFIG,
} from "./types.js";

// ═══════════════════════════════════════════════════════════════════════════════
// RE-EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

// Types
export type {
  VenueType,
  EvmDexFamily,
  CoreVenue,
  EvmVenue,
  Venue,
  UnifiedToken,
  PriceQuote,
  NormalizedPrice,
  ArbType,
  ArbOpportunity,
  CoreOrderLeg,
  EvmSwapLeg,
  BridgeLeg,
  RouteLeg,
  ArbRoute,
  ScannerConfig,
  ScannerEvent,
  ScannerEventHandler,
} from "./types.js";

export { DEFAULT_SCANNER_CONFIG } from "./types.js";

// Components
export { PoolIndex, type PoolIndexOptions, KNOWN_EVM_TOKENS, STABLE_SYMBOLS } from "./poolIndex.js";
export { PriceFeed, type PriceFeedOptions, USD_TOKENS } from "./priceFeed.js";
export { OpportunityDetector, type OpportunityDetectorOptions, DEFAULT_COSTS } from "./opportunityDetector.js";
export { RouteBuilder, type RouteBuilderOptions, DEFAULT_SLIPPAGE_BPS, DEFAULT_AGGRESSION_BPS } from "./routeBuilder.js";

// ═══════════════════════════════════════════════════════════════════════════════
// UNIFIED SCANNER CLASS
// ═══════════════════════════════════════════════════════════════════════════════

export interface ScannerOptions {
  publicClient: PublicClient;
  registry: TokenRegistry;
  rpc: string;
  daemon?: DaemonClient;
  arbContractAddress?: Address;
  config?: Partial<ScannerConfig>;
  enabledDexes?: string[];
  enableDexScreener?: boolean;
}

/**
 * Unified Arbitrage Scanner
 * 
 * Combines all scanner components into a single, easy-to-use class.
 * 
 * @example
 * ```typescript
 * const scanner = new Scanner({
 *   publicClient,
 *   registry,
 *   rpc: "https://rpc.hyperliquid.xyz/evm",
 *   daemon,
 *   arbContractAddress: "0x...",
 * });
 * 
 * await scanner.initialize();
 * 
 * scanner.onOpportunity((op) => {
 *   console.log(`Found arb: ${op.baseSymbol} +${op.netProfitBps}bps`);
 * });
 * 
 * const opportunities = await scanner.scan();
 * ```
 */
export class Scanner {
  readonly poolIndex: PoolIndex;
  readonly priceFeed: PriceFeed;
  readonly opportunityDetector: OpportunityDetector;
  readonly routeBuilder: RouteBuilder;
  
  private config: ScannerConfig;
  private initialized = false;
  private scanning = false;
  private scanInterval?: NodeJS.Timeout;
  private eventHandlers: ScannerEventHandler[] = [];
  
  constructor(opts: ScannerOptions) {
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
    
    // Initialize components
    this.poolIndex = new PoolIndex({
      publicClient: opts.publicClient,
      registry: opts.registry,
      rpc: opts.rpc,
      enabledDexes: opts.enabledDexes,
      enableDexScreener: opts.enableDexScreener,
    });
    
    this.priceFeed = new PriceFeed({
      publicClient: opts.publicClient,
      registry: opts.registry,
      poolIndex: this.poolIndex,
      rpc: opts.rpc,
      daemon: opts.daemon,
      config: this.config,
    });
    
    this.opportunityDetector = new OpportunityDetector({
      priceFeed: this.priceFeed,
      poolIndex: this.poolIndex,
      config: this.config,
    });
    
    this.routeBuilder = new RouteBuilder({
      poolIndex: this.poolIndex,
      arbContractAddress: opts.arbContractAddress,
      config: this.config,
    });
    
    // Forward events from opportunity detector
    this.opportunityDetector.onEvent((event) => {
      this.emit(event);
    });
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // INITIALIZATION
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Initialize the scanner (load pool index)
   */
  async initialize(): Promise<{ coreCount: number; evmCount: number; tokenCount: number }> {
    const stats = await this.poolIndex.load();
    this.initialized = true;
    return stats;
  }
  
  /**
   * Discover additional EVM pools for specific tokens
   */
  async discoverPools(tokenSymbols: string[]): Promise<number> {
    return this.poolIndex.discoverEvmPools(tokenSymbols);
  }
  
  /**
   * Add a single EVM pool manually
   */
  async addPool(poolAddress: Address): Promise<boolean> {
    return this.poolIndex.addEvmPool(poolAddress);
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // EVENT HANDLING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Subscribe to scanner events
   */
  onEvent(handler: ScannerEventHandler): void {
    this.eventHandlers.push(handler);
  }
  
  /**
   * Convenience: subscribe to opportunity found events only
   */
  onOpportunity(handler: (op: ArbOpportunity) => void): void {
    this.onEvent((event) => {
      if (event.type === "opportunity_found") {
        handler(event.opportunity);
      }
    });
  }
  
  private emit(event: ScannerEvent): void {
    for (const handler of this.eventHandlers) {
      try {
        handler(event);
      } catch (e) {
        console.warn("[Scanner] Event handler error:", e);
      }
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // SCANNING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Run a single scan for all opportunities
   */
  async scan(): Promise<ArbOpportunity[]> {
    if (!this.initialized) {
      throw new Error("Scanner not initialized. Call initialize() first.");
    }
    
    return this.opportunityDetector.scanAll();
  }
  
  /**
   * Scan a specific token
   */
  async scanToken(tokenSymbol: string): Promise<ArbOpportunity[]> {
    if (!this.initialized) {
      throw new Error("Scanner not initialized. Call initialize() first.");
    }
    
    return this.opportunityDetector.scanToken(tokenSymbol);
  }
  
  /**
   * Start continuous scanning
   */
  startContinuousScan(intervalMs?: number): void {
    if (this.scanning) return;
    
    this.scanning = true;
    const interval = intervalMs ?? this.config.scanIntervalMs;
    
    const doScan = async () => {
      try {
        // Clear expired opportunities
        this.opportunityDetector.clearExpired();
        
        // Run scan
        await this.scan();
      } catch (e) {
        this.emit({ type: "error", error: String(e), context: "continuous_scan" });
      }
    };
    
    // Run immediately
    doScan();
    
    // Set interval
    this.scanInterval = setInterval(doScan, interval);
  }
  
  /**
   * Stop continuous scanning
   */
  stopContinuousScan(): void {
    if (this.scanInterval) {
      clearInterval(this.scanInterval);
      this.scanInterval = undefined;
    }
    this.scanning = false;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // OPPORTUNITY MANAGEMENT
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get currently active opportunities
   */
  getOpportunities(): ArbOpportunity[] {
    return this.opportunityDetector.getActiveOpportunities();
  }
  
  /**
   * Get the best current opportunity
   */
  getBestOpportunity(): ArbOpportunity | null {
    return this.opportunityDetector.getBestOpportunity();
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // ROUTE BUILDING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Build executable route from opportunity
   */
  buildRoute(opportunity: ArbOpportunity, sizeUsd: number): ArbRoute | null {
    return this.routeBuilder.buildRoute(opportunity, sizeUsd);
  }
  
  /**
   * Build route for best opportunity
   */
  buildBestRoute(sizeUsd?: number): ArbRoute | null {
    const best = this.getBestOpportunity();
    if (!best) return null;
    
    return this.buildRoute(best, sizeUsd ?? this.config.referenceSizeUsd);
  }
  
  /**
   * Validate a route
   */
  validateRoute(route: ArbRoute): { valid: boolean; errors: string[] } {
    return this.routeBuilder.validateRoute(route);
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // PRICE QUERIES
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get all prices for a token
   */
  async getPrices(tokenSymbol: string) {
    return this.priceFeed.getAllPrices(tokenSymbol);
  }
  
  /**
   * Get best buy/sell prices for a token
   */
  async getBestPrices(tokenSymbol: string) {
    return this.priceFeed.getBestPrices(tokenSymbol);
  }
  
  /**
   * Get USD price for a token
   */
  async getUsdPrice(tokenSymbol: string): Promise<number | null> {
    return this.priceFeed.getUsdPrice(tokenSymbol);
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // STATISTICS
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get scanner statistics
   */
  getStats() {
    const poolStats = this.poolIndex.getStats();
    const opportunities = this.getOpportunities();
    
    return {
      initialized: this.initialized,
      scanning: this.scanning,
      pools: poolStats,
      opportunities: {
        count: opportunities.length,
        byType: {
          core_core: opportunities.filter(o => o.type === "core_core").length,
          core_evm: opportunities.filter(o => o.type === "core_evm").length,
          evm_evm: opportunities.filter(o => o.type === "evm_evm").length,
        },
        bestProfitBps: opportunities.reduce((max, o) => Math.max(max, o.netProfitBps), 0),
      },
    };
  }
  
  /**
   * Get list of arbitrageable tokens
   */
  getArbitrageableTokens(): { symbol: string; core: boolean; evm: boolean; bridge: boolean }[] {
    const tokens = this.poolIndex.getAllTokens();
    return tokens.map(t => ({
      symbol: t.symbol,
      ...this.poolIndex.isArbitrageable(t.symbol),
    })).filter(t => t.core || t.evm || t.bridge);
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// FACTORY FUNCTION
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Create and initialize a scanner
 */
export async function createScanner(opts: ScannerOptions): Promise<Scanner> {
  const scanner = new Scanner(opts);
  await scanner.initialize();
  return scanner;
}

