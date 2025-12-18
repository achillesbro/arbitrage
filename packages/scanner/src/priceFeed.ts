/**
 * Price Feed
 * 
 * Fetches and normalizes prices from all venues:
 * - Core: BBO (best bid/ask) via daemon or HTTP
 * - EVM: Quotes via DEX quoters
 * 
 * Normalizes all prices to USD for comparison.
 */

import type { Address, PublicClient } from "viem";
import type { DaemonClient } from "@arb/hypercore";
import { MarketData, CoreHttp, endpoints, TokenRegistry } from "@arb/hypercore";
import { makeEvmAdapter, getProfileByKey } from "@amm-arb-bot/core";
import type { IEvmSwapAdapter, SwapPlan } from "@amm-arb-bot/core";
import type { PoolIndex } from "./poolIndex.js";
import type { 
  CoreVenue, 
  EvmVenue, 
  Venue, 
  PriceQuote, 
  NormalizedPrice,
  ScannerConfig 
} from "./types.js";

// ═══════════════════════════════════════════════════════════════════════════════
// CONSTANTS
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * USD quote tokens - these are treated as $1 for normalization
 */
const USD_TOKENS = new Set(["USDC", "USDH", "USDT0", "USDe"]);

/**
 * Default reference size for quoting (in base units)
 */
const DEFAULT_QUOTE_SIZE_USD = 100;

// ═══════════════════════════════════════════════════════════════════════════════
// PRICE FEED CLASS
// ═══════════════════════════════════════════════════════════════════════════════

export interface PriceFeedOptions {
  publicClient: PublicClient;
  registry: TokenRegistry;
  poolIndex: PoolIndex;
  rpc: string;
  daemon?: DaemonClient;
  config?: Partial<ScannerConfig>;
}

export class PriceFeed {
  private publicClient: PublicClient;
  private registry: TokenRegistry;
  private poolIndex: PoolIndex;
  private rpc: string;
  private daemon?: DaemonClient;
  private config: ScannerConfig;
  
  // Market data client for Core
  private coreMarket: MarketData;
  
  // Cached EVM adapters by DEX key
  private evmAdapters = new Map<string, IEvmSwapAdapter>();
  
  // Price cache for reference (HYPE/USD, etc.)
  private refPriceCache = new Map<string, { price: number; ts: number }>();
  private readonly REF_PRICE_TTL_MS = 5000; // 5 second cache
  
  constructor(opts: PriceFeedOptions) {
    this.publicClient = opts.publicClient;
    this.registry = opts.registry;
    this.poolIndex = opts.poolIndex;
    this.rpc = opts.rpc;
    this.daemon = opts.daemon;
    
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
    
    // Initialize Core market data
    const net = (process.env.NET ?? "mainnet") as "mainnet" | "testnet";
    const { rest } = endpoints(net);
    const httpc = new CoreHttp(`${rest}/info`, "");
    this.coreMarket = new MarketData(httpc, undefined, this.daemon);
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // CORE PRICE FETCHING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get price quote from Core venue
   */
  async getCoreQuote(venue: CoreVenue, side: "buy" | "sell"): Promise<PriceQuote | null> {
    try {
      const bbo = await this.coreMarket.bestBidAskBySymbols(
        venue.baseSym,
        venue.quoteSym,
        this.registry
      );
      
      // Calculate effective price based on side
      const price = side === "buy" ? bbo.askPx : bbo.bidPx;
      
      // Calculate reference amounts
      const refSizeUsd = this.config.referenceSizeUsd;
      const baseSize = refSizeUsd / price; // Approximate base size
      
      const amountIn = side === "buy"
        ? BigInt(Math.floor(refSizeUsd * 10 ** venue.quoteDecimals))  // Quote in
        : BigInt(Math.floor(baseSize * 10 ** venue.baseDecimals));    // Base in
        
      const amountOut = side === "buy"
        ? BigInt(Math.floor(baseSize * 10 ** venue.baseDecimals))     // Base out
        : BigInt(Math.floor(baseSize * price * 10 ** venue.quoteDecimals)); // Quote out
      
      return {
        venue,
        side,
        baseSymbol: venue.baseSym,
        quoteSymbol: venue.quoteSym,
        price,
        amountIn,
        amountOut,
        timestamp: Date.now(),
        spreadBps: this.config.coreSpreadBps,
      };
    } catch (e) {
      console.warn(`[PriceFeed] Core quote failed for ${venue.baseSym}/${venue.quoteSym}:`, e);
      return null;
    }
  }
  
  /**
   * Get all Core quotes for a base token
   */
  async getAllCoreQuotes(baseSym: string): Promise<PriceQuote[]> {
    const venues = this.poolIndex.getCoreVenuesForBase(baseSym);
    const quotes: PriceQuote[] = [];
    
    for (const venue of venues) {
      const [buyQuote, sellQuote] = await Promise.all([
        this.getCoreQuote(venue, "buy"),
        this.getCoreQuote(venue, "sell"),
      ]);
      
      if (buyQuote) quotes.push(buyQuote);
      if (sellQuote) quotes.push(sellQuote);
    }
    
    return quotes;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // EVM PRICE FETCHING
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get or create EVM adapter for a DEX
   */
  private getEvmAdapter(dexKey: string): IEvmSwapAdapter | null {
    let adapter = this.evmAdapters.get(dexKey);
    if (adapter) return adapter;
    
    try {
      const profile = getProfileByKey(dexKey);
      adapter = makeEvmAdapter(
        { publicClient: this.publicClient, walletClient: null as any },
        profile,
        this.rpc
      );
      this.evmAdapters.set(dexKey, adapter);
      return adapter;
    } catch (e) {
      console.warn(`[PriceFeed] Failed to create adapter for ${dexKey}:`, e);
      return null;
    }
  }
  
  /**
   * Get price quote from EVM venue
   */
  async getEvmQuote(
    venue: EvmVenue,
    side: "buy" | "sell",
    baseToken: Address,
    quoteToken: Address
  ): Promise<PriceQuote | null> {
    const adapter = this.getEvmAdapter(venue.dexKey);
    if (!adapter) return null;
    
    try {
      // Determine direction
      const isToken0Base = venue.token0.toLowerCase() === baseToken.toLowerCase();
      const tokenIn = side === "buy" ? quoteToken : baseToken;
      const tokenOut = side === "buy" ? baseToken : quoteToken;
      
      const baseDecimals = isToken0Base ? venue.token0Decimals : venue.token1Decimals;
      const quoteDecimals = isToken0Base ? venue.token1Decimals : venue.token0Decimals;
      
      // Calculate reference amount
      const refSizeUsd = this.config.referenceSizeUsd;
      
      // Get approximate price first (from token symbol mapping)
      const baseSymbol = isToken0Base ? venue.token0Symbol : venue.token1Symbol;
      const quoteSymbol = isToken0Base ? venue.token1Symbol : venue.token0Symbol;
      
      // Estimate amount in
      let amountIn: bigint;
      if (side === "buy") {
        // Buying base with quote - use quote amount
        amountIn = BigInt(Math.floor(refSizeUsd * 10 ** quoteDecimals));
      } else {
        // Selling base for quote - estimate base amount
        // We need price first, so use a heuristic
        amountIn = BigInt(Math.floor((refSizeUsd / 10) * 10 ** baseDecimals)); // Assume ~$10/token
      }
      
      // Build swap plan
      const plan: SwapPlan = {
        familyKey: venue.dexKey,
        pool: venue.pool,
        tokenIn,
        tokenOut,
        amount: amountIn,
        side: "exactIn",
        recipient: "0x0000000000000000000000000000000000000001" as Address, // Dummy for quote
        fee: venue.fee,
        tickSpacing: venue.tickSpacing,
        slippageBps: this.config.evmSlippageBps,
      };
      
      // Get quote
      const { quote } = await adapter.planAndQuote(plan);
      
      // Calculate effective price
      const amountInNum = Number(quote.amountIn) / 10 ** (side === "buy" ? quoteDecimals : baseDecimals);
      const amountOutNum = Number(quote.amountOut) / 10 ** (side === "buy" ? baseDecimals : quoteDecimals);
      
      const price = side === "buy"
        ? amountInNum / amountOutNum  // quote/base
        : amountOutNum / amountInNum; // quote/base
      
      // Estimate fee based on pool type
      let feeRate = 0;
      if (venue.fee) {
        feeRate = venue.fee / 10000; // Convert from bps
      } else if (venue.family === "univ2") {
        feeRate = 30; // 0.3% default for V2
      }
      
      return {
        venue,
        side,
        baseSymbol: baseSymbol ?? "UNKNOWN",
        quoteSymbol: quoteSymbol ?? "UNKNOWN",
        price,
        amountIn: quote.amountIn,
        amountOut: quote.amountOut,
        timestamp: Date.now(),
        feeRate,
        spreadBps: this.config.evmSlippageBps,
        gasEstimate: quote.aux?.gasEstimate as bigint | undefined,
      };
    } catch (e) {
      console.warn(`[PriceFeed] EVM quote failed for ${venue.pool}:`, e);
      return null;
    }
  }
  
  /**
   * Get all EVM quotes for a token
   */
  async getAllEvmQuotes(tokenSymbol: string): Promise<PriceQuote[]> {
    const token = this.poolIndex.getToken(tokenSymbol);
    if (!token?.evmAddress) return [];
    
    const venues = this.poolIndex.getEvmVenuesForToken(token.evmAddress);
    const quotes: PriceQuote[] = [];
    
    for (const venue of venues) {
      // Determine base/quote orientation
      const isToken0 = venue.token0.toLowerCase() === token.evmAddress.toLowerCase();
      const baseToken = token.evmAddress;
      const quoteToken = isToken0 ? venue.token1 : venue.token0;
      
      const [buyQuote, sellQuote] = await Promise.all([
        this.getEvmQuote(venue, "buy", baseToken, quoteToken),
        this.getEvmQuote(venue, "sell", baseToken, quoteToken),
      ]);
      
      if (buyQuote) quotes.push(buyQuote);
      if (sellQuote) quotes.push(sellQuote);
    }
    
    return quotes;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // PRICE NORMALIZATION (TO USD)
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get USD price for a token (for normalization)
   * Stables = $1, others via Core market
   */
  async getUsdPrice(tokenSymbol: string): Promise<number | null> {
    // Stables are $1
    if (USD_TOKENS.has(tokenSymbol)) {
      return 1;
    }
    
    // Check cache
    const cached = this.refPriceCache.get(tokenSymbol);
    if (cached && Date.now() - cached.ts < this.REF_PRICE_TTL_MS) {
      return cached.price;
    }
    
    // Try to get from Core market (vs any stable)
    for (const stable of USD_TOKENS) {
      try {
        const bbo = await this.coreMarket.bestBidAskBySymbols(
          tokenSymbol,
          stable,
          this.registry
        );
        
        const price = bbo.midPx;
        this.refPriceCache.set(tokenSymbol, { price, ts: Date.now() });
        return price;
      } catch {
        // Try next stable
        continue;
      }
    }
    
    return null;
  }
  
  /**
   * Normalize a price quote to USD terms
   */
  async normalizeToUsd(quote: PriceQuote): Promise<NormalizedPrice | null> {
    // Get USD price of quote token
    const quoteUsdPrice = await this.getUsdPrice(quote.quoteSymbol);
    if (quoteUsdPrice === null) {
      // If quote token has no USD price, can't normalize
      return null;
    }
    
    // Convert price to USD
    const priceUsd = quote.price * quoteUsdPrice;
    
    // Calculate bid/ask in USD
    const spreadFactor = 1 + (quote.spreadBps ?? 0) / 10000;
    const bidPriceUsd = priceUsd / spreadFactor;
    const askPriceUsd = priceUsd * spreadFactor;
    
    return {
      venue: quote.venue,
      baseSymbol: quote.baseSymbol,
      priceUsd,
      bidPriceUsd: quote.side === "sell" ? priceUsd : bidPriceUsd,
      askPriceUsd: quote.side === "buy" ? priceUsd : askPriceUsd,
      timestamp: quote.timestamp,
    };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // AGGREGATED PRICE DATA
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get all prices for a token across all venues
   */
  async getAllPrices(tokenSymbol: string): Promise<{
    core: PriceQuote[];
    evm: PriceQuote[];
    normalized: NormalizedPrice[];
  }> {
    const [coreQuotes, evmQuotes] = await Promise.all([
      this.getAllCoreQuotes(tokenSymbol),
      this.getAllEvmQuotes(tokenSymbol),
    ]);
    
    // Normalize all quotes
    const allQuotes = [...coreQuotes, ...evmQuotes];
    const normalizedPromises = allQuotes.map(q => this.normalizeToUsd(q));
    const normalizedResults = await Promise.all(normalizedPromises);
    const normalized = normalizedResults.filter((n): n is NormalizedPrice => n !== null);
    
    return {
      core: coreQuotes,
      evm: evmQuotes,
      normalized,
    };
  }
  
  /**
   * Get best buy and sell prices for a token
   */
  async getBestPrices(tokenSymbol: string): Promise<{
    bestBuy: NormalizedPrice | null;   // Lowest ask (cheapest to buy)
    bestSell: NormalizedPrice | null;  // Highest bid (best to sell to)
  }> {
    const { normalized } = await this.getAllPrices(tokenSymbol);
    
    let bestBuy: NormalizedPrice | null = null;
    let bestSell: NormalizedPrice | null = null;
    
    for (const price of normalized) {
      // Best buy = lowest ask
      if (price.askPriceUsd !== undefined) {
        if (!bestBuy || price.askPriceUsd < (bestBuy.askPriceUsd ?? Infinity)) {
          bestBuy = price;
        }
      }
      
      // Best sell = highest bid
      if (price.bidPriceUsd !== undefined) {
        if (!bestSell || price.bidPriceUsd > (bestSell.bidPriceUsd ?? 0)) {
          bestSell = price;
        }
      }
    }
    
    return { bestBuy, bestSell };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // BATCH OPERATIONS
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get prices for multiple tokens (rate-limited)
   */
  async getBatchPrices(tokenSymbols: string[]): Promise<Map<string, {
    core: PriceQuote[];
    evm: PriceQuote[];
    normalized: NormalizedPrice[];
  }>> {
    const results = new Map<string, {
      core: PriceQuote[];
      evm: PriceQuote[];
      normalized: NormalizedPrice[];
    }>();
    
    // Process in batches
    const batchSize = this.config.quoteBatchSize;
    
    for (let i = 0; i < tokenSymbols.length; i += batchSize) {
      const batch = tokenSymbols.slice(i, i + batchSize);
      const batchPromises = batch.map(sym => this.getAllPrices(sym));
      const batchResults = await Promise.all(batchPromises);
      
      for (let j = 0; j < batch.length; j++) {
        results.set(batch[j], batchResults[j]);
      }
      
      // Small delay between batches to avoid rate limits
      if (i + batchSize < tokenSymbols.length) {
        await new Promise(r => setTimeout(r, 100));
      }
    }
    
    return results;
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

export { USD_TOKENS };

