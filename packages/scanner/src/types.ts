/**
 * Arbitrage Scanner Types
 * 
 * Defines the core data structures for:
 * - Venue abstraction (Core vs EVM pools)
 * - Price representation
 * - Arbitrage opportunity detection
 * - Route building
 */

import type { Address } from "viem";

// ═══════════════════════════════════════════════════════════════════════════════
// VENUE TYPES - Abstract representation of trading venues
// ═══════════════════════════════════════════════════════════════════════════════

export type VenueType = "core" | "evm";

export type EvmDexFamily = "univ2" | "univ3" | "algebra" | "univ2_solidly";

/**
 * Core trading pair (Hyperliquid L1 spot)
 */
export interface CoreVenue {
  type: "core";
  pairIndex: number;
  assetId: number;
  baseSym: string;
  quoteSym: string;
  baseDecimals: number;
  quoteDecimals: number;
}

/**
 * EVM DEX pool
 */
export interface EvmVenue {
  type: "evm";
  pool: Address;
  dexKey: string;             // e.g., "hyperswap_v3", "kittenswap_algebra"
  family: EvmDexFamily;
  token0: Address;
  token1: Address;
  token0Symbol?: string;
  token1Symbol?: string;
  token0Decimals: number;
  token1Decimals: number;
  fee?: number;               // For V3/Algebra (in bps or raw)
  tickSpacing?: number;       // For tick-spacing variants
  stable?: boolean;           // For Solidly
}

export type Venue = CoreVenue | EvmVenue;

// ═══════════════════════════════════════════════════════════════════════════════
// TOKEN MAPPING - Links between Core tokens and EVM tokens
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Unified token representation across Core and EVM
 */
export interface UnifiedToken {
  symbol: string;
  coreId?: number;            // Core token index (if exists on Core)
  coreDecimals?: number;
  evmAddress?: Address;       // EVM address (if exists on EVM)
  evmDecimals?: number;
  isStable: boolean;          // Is this a stablecoin (for USD normalization)
}

// ═══════════════════════════════════════════════════════════════════════════════
// PRICE TYPES - Normalized price representation
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Price quote from a venue
 */
export interface PriceQuote {
  venue: Venue;
  side: "buy" | "sell";       // buy = acquire base, sell = dispose base
  baseSymbol: string;
  quoteSymbol: string;
  price: number;              // Effective price (quote per base)
  amountIn: bigint;           // Amount in (quote for buy, base for sell)
  amountOut: bigint;          // Amount out (base for buy, quote for sell)
  timestamp: number;
  
  // Execution costs
  feeRate?: number;           // Trading fee (bps)
  spreadBps?: number;         // Bid-ask spread (Core) or slippage (EVM)
  gasEstimate?: bigint;       // EVM gas estimate
}

/**
 * Normalized price for comparison (in USD or common quote)
 */
export interface NormalizedPrice {
  venue: Venue;
  baseSymbol: string;
  priceUsd: number;           // Price in USD terms
  bidPriceUsd?: number;       // Bid price (for selling)
  askPriceUsd?: number;       // Ask price (for buying)
  liquidityUsd?: number;      // Available liquidity estimate
  timestamp: number;
}

// ═══════════════════════════════════════════════════════════════════════════════
// ARBITRAGE OPPORTUNITY TYPES
// ═══════════════════════════════════════════════════════════════════════════════

export type ArbType = 
  | "core_core"               // Two Core pairs (e.g., HYPE/USDC + HYPE/USDH)
  | "core_evm"                // Buy on Core, sell on EVM (or vice versa)
  | "evm_evm";                // Two EVM pools (atomic via contract)

/**
 * Detected arbitrage opportunity
 */
export interface ArbOpportunity {
  id: string;                 // Unique identifier
  type: ArbType;
  baseSymbol: string;         // Token being arbitraged
  
  // Buy leg
  buyVenue: Venue;
  buyPrice: number;           // Effective buy price (USD)
  buyQuoteSymbol: string;     // Quote token used to buy
  
  // Sell leg
  sellVenue: Venue;
  sellPrice: number;          // Effective sell price (USD)
  sellQuoteSymbol: string;    // Quote token received
  
  // Profit calculation
  spreadBps: number;          // Raw spread before costs (sell - buy) / buy
  netProfitBps: number;       // Spread after fees/slippage/gas
  estimatedProfitUsd: number; // Estimated profit in USD for reference size
  maxSizeUsd: number;         // Max size before price impact
  
  // Costs breakdown
  buyFeeBps: number;
  sellFeeBps: number;
  buySlippageBps: number;
  sellSlippageBps: number;
  gasCostUsd?: number;        // EVM gas cost
  bridgeCostUsd?: number;     // Bridge cost (for core_evm)
  
  timestamp: number;
  confidence: "high" | "medium" | "low";  // Quote freshness confidence
}

// ═══════════════════════════════════════════════════════════════════════════════
// ROUTE TYPES - Executable arbitrage routes
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Core order leg
 */
export interface CoreOrderLeg {
  type: "core_order";
  pairIndex: number;
  assetId: number;
  side: "buy" | "sell";
  baseSym: string;
  quoteSym: string;
  limitPx: number;
  sz: number;
  szDecimals: number;
}

/**
 * EVM swap leg
 */
export interface EvmSwapLeg {
  type: "evm_swap";
  pool: Address;
  router: Address;
  dexKey: string;
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  amountOutMin: bigint;
  fee?: number;
  tickSpacing?: number;
  stable?: boolean;
}

/**
 * Bridge leg (Core ↔ EVM)
 */
export interface BridgeLeg {
  type: "bridge";
  direction: "core_to_evm" | "evm_to_core";
  tokenSymbol: string;
  evmToken?: Address;
  amountHuman: string;
}

export type RouteLeg = CoreOrderLeg | EvmSwapLeg | BridgeLeg;

/**
 * Complete executable route
 */
export interface ArbRoute {
  opportunity: ArbOpportunity;
  legs: RouteLeg[];
  totalGasEstimate?: bigint;
  
  // For EVM-EVM atomic execution
  isAtomic: boolean;
  arbContractAddress?: Address;
  profitToken?: Address;
  minProfit?: bigint;
}

// ═══════════════════════════════════════════════════════════════════════════════
// SCANNER CONFIGURATION
// ═══════════════════════════════════════════════════════════════════════════════

export interface ScannerConfig {
  // Minimum thresholds
  minProfitBps: number;           // Minimum net profit (default: 10 bps = 0.1%)
  minProfitUsd: number;           // Minimum USD profit (default: $1)
  minLiquidityUsd: number;        // Minimum liquidity to consider (default: $100)
  
  // Size parameters
  referenceSizeUsd: number;       // Size for profit estimation (default: $100)
  maxSizeUsd: number;             // Max position size (default: $10000)
  
  // Cost estimates
  coreSpreadBps: number;          // Default Core spread (default: 10 bps)
  evmSlippageBps: number;         // Default EVM slippage (default: 50 bps)
  evmGasGwei: number;             // Gas price estimate (default: 1 gwei)
  bridgeFeeUsd: number;           // Bridge cost estimate (default: $0.50)
  
  // Filtering
  enabledVenues: VenueType[];     // Which venues to scan
  enabledDexes?: string[];        // Which EVM DEXes to scan (all if undefined)
  baseTokens?: string[];          // Which tokens to scan (all if undefined)
  quoteTokens?: string[];         // Which quote tokens to consider
  
  // Rate limiting
  quoteBatchSize: number;         // Max concurrent quote requests
  scanIntervalMs: number;         // Time between full scans
}

export const DEFAULT_SCANNER_CONFIG: ScannerConfig = {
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
};

// ═══════════════════════════════════════════════════════════════════════════════
// SCANNER EVENTS
// ═══════════════════════════════════════════════════════════════════════════════

export type ScannerEvent =
  | { type: "opportunity_found"; opportunity: ArbOpportunity }
  | { type: "opportunity_expired"; id: string }
  | { type: "scan_complete"; opportunities: number; duration: number }
  | { type: "error"; error: string; context?: string };

export type ScannerEventHandler = (event: ScannerEvent) => void;

