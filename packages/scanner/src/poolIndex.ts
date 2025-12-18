/**
 * Pool Index
 * 
 * Maintains an index of all tradeable venues:
 * - Core pairs (from spotMeta via registry)
 * - EVM pools (from known DEXes + DexScreener discovery)
 * 
 * Also maintains token mappings between Core and EVM.
 */

import type { Address, PublicClient } from "viem";
import type { TokenRegistry, PairMeta, TokenMeta } from "@arb/hypercore";
import { ROUTER_PROFILES, classifyPool, getPoolMetadata, setPoolMetadata, fetchPairsByToken } from "@amm-arb-bot/core";
import type { CoreVenue, EvmVenue, UnifiedToken, EvmDexFamily } from "./types.js";

// ═══════════════════════════════════════════════════════════════════════════════
// TOKEN MAPPING
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Known EVM token addresses on HyperEVM
 * These are tokens that exist both on Core and EVM
 */
const KNOWN_EVM_TOKENS: Record<string, Address> = {
  // Stables
  USDC: "0xEf7F7573518E0A8702bCE79EAc5191E991a93A23",
  USDH: "0xa0cE87c60d4422f1a99E2E20dADccb97f8Ed0C85",
  USDT0: "0xB8CE59FC3717ada4C02eaDF9682A9e934F625ebb",
  USDe: "0x5d3a1Ff2b6BAb83b63cd9AD0787074081a52ef34",
  // Native
  WHYPE: "0x5555555555555555555555555555555555555555",
  HYPE: "0x5555555555555555555555555555555555555555", // Alias
  // Common tokens (add as discovered)
  PURR: "0xC4441c2BE5d8fA8126822B9929CA0b81Ea0DE38E",
};

/**
 * Stablecoin symbols
 */
const STABLE_SYMBOLS = new Set(["USDC", "USDH", "USDT0", "USDe"]);

// ═══════════════════════════════════════════════════════════════════════════════
// POOL INDEX CLASS
// ═══════════════════════════════════════════════════════════════════════════════

export interface PoolIndexOptions {
  publicClient: PublicClient;
  registry: TokenRegistry;
  rpc: string;
  enabledDexes?: string[];      // Filter to specific DEXes
  enableDexScreener?: boolean;  // Enable DexScreener discovery
}

export class PoolIndex {
  private publicClient: PublicClient;
  private registry: TokenRegistry;
  private rpc: string;
  private enabledDexes: Set<string>;
  private enableDexScreener: boolean;
  
  // Indexed data
  private coreVenues = new Map<string, CoreVenue>();      // baseSym/quoteSym -> venue
  private evmVenues = new Map<string, EvmVenue>();        // pool address -> venue
  private tokenMap = new Map<string, UnifiedToken>();     // symbol -> unified token
  
  // Reverse lookups
  private evmPoolsByToken = new Map<string, Set<string>>(); // token addr -> pool addrs
  private coreBySymbol = new Map<string, CoreVenue[]>();    // base symbol -> venues
  
  constructor(opts: PoolIndexOptions) {
    this.publicClient = opts.publicClient;
    this.registry = opts.registry;
    this.rpc = opts.rpc;
    this.enabledDexes = new Set(opts.enabledDexes ?? ROUTER_PROFILES.map(p => p.key));
    this.enableDexScreener = opts.enableDexScreener ?? false;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // INITIALIZATION
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Load all venues from registry and known DEXes
   */
  async load(): Promise<{ coreCount: number; evmCount: number; tokenCount: number }> {
    // Load Core pairs from registry
    this.loadCorePairs();
    
    // Load known EVM pools from router profiles
    await this.loadKnownEvmPools();
    
    // Build unified token map
    this.buildTokenMap();
    
    return {
      coreCount: this.coreVenues.size,
      evmCount: this.evmVenues.size,
      tokenCount: this.tokenMap.size,
    };
  }
  
  /**
   * Discover additional EVM pools via DexScreener
   */
  async discoverEvmPools(tokenSymbols: string[]): Promise<number> {
    if (!this.enableDexScreener) return 0;
    
    let discovered = 0;
    
    for (const symbol of tokenSymbols) {
      const token = this.tokenMap.get(symbol);
      if (!token?.evmAddress) continue;
      
      try {
        const pairs = await fetchPairsByToken(token.evmAddress);
        
        for (const pair of pairs) {
          const poolAddr = pair.pairAddress.toLowerCase() as Address;
          if (this.evmVenues.has(poolAddr)) continue;
          
          // Classify and add
          const added = await this.addEvmPool(poolAddr);
          if (added) discovered++;
        }
      } catch (e) {
        // DexScreener rate limit or error - continue
        console.warn(`[PoolIndex] DexScreener fetch failed for ${symbol}:`, e);
      }
    }
    
    return discovered;
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // CORE PAIR LOADING
  // ─────────────────────────────────────────────────────────────────────────────
  
  private loadCorePairs(): void {
    // Iterate all pairs in registry
    // The registry has pairsBySymbol which we can iterate
    // We need to access internal data - check if registry exposes iteration
    
    // For now, iterate known symbols and find their pairs
    const allSymbols = this.getAllCoreSymbols();
    
    for (const baseSym of allSymbols) {
      const pairs = this.registry.pairsForSymbol(baseSym);
      
      for (const pair of pairs) {
        const pairMeta = this.registry.getPairByIndex(pair.index);
        if (!pairMeta) continue;
        
        const baseToken = this.registry.getBySymbol(pairMeta.baseSym);
        const quoteToken = this.registry.getBySymbol(pairMeta.quoteSym);
        
        if (!baseToken || !quoteToken) continue;
        
        const venue: CoreVenue = {
          type: "core",
          pairIndex: pairMeta.pairIndex,
          assetId: pairMeta.assetId,
          baseSym: pairMeta.baseSym,
          quoteSym: pairMeta.quoteSym,
          baseDecimals: baseToken.decimals,
          quoteDecimals: quoteToken.decimals,
        };
        
        const key = `${pairMeta.baseSym}/${pairMeta.quoteSym}`;
        this.coreVenues.set(key, venue);
        
        // Add to reverse lookup
        const existing = this.coreBySymbol.get(pairMeta.baseSym) ?? [];
        existing.push(venue);
        this.coreBySymbol.set(pairMeta.baseSym, existing);
      }
    }
  }
  
  private getAllCoreSymbols(): string[] {
    // Get all token symbols from registry
    // Since registry doesn't expose iteration, we'll check common patterns
    const symbols = new Set<string>();
    
    // Add stables
    for (const stable of STABLE_SYMBOLS) {
      if (this.registry.getBySymbol(stable)) {
        symbols.add(stable);
      }
    }
    
    // Add known EVM tokens that might exist on Core
    for (const symbol of Object.keys(KNOWN_EVM_TOKENS)) {
      if (this.registry.getBySymbol(symbol)) {
        symbols.add(symbol);
      }
    }
    
    // Add HYPE
    if (this.registry.getBySymbol("HYPE")) {
      symbols.add("HYPE");
    }
    
    // Try common meme coins and tokens
    const commonTokens = [
      "PURR", "KNTQ", "BUDDY", "JEFF", "CATBAL", "SCHIZO",
      "MON", "PIP", "LIQD", "YPURR", "MICHI"
    ];
    
    for (const sym of commonTokens) {
      if (this.registry.getBySymbol(sym)) {
        symbols.add(sym);
      }
    }
    
    return [...symbols];
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // EVM POOL LOADING
  // ─────────────────────────────────────────────────────────────────────────────
  
  private async loadKnownEvmPools(): Promise<void> {
    // For each enabled DEX, we need to discover pools
    // This is tricky without on-chain enumeration
    
    // For now, we'll seed with some known high-liquidity pools
    // In production, these would come from:
    // 1. On-chain factory getPair/getPool calls
    // 2. DexScreener API
    // 3. Pre-populated cache
    
    const knownPools = await this.getKnownPoolSeeds();
    
    for (const pool of knownPools) {
      await this.addEvmPool(pool);
    }
  }
  
  private async getKnownPoolSeeds(): Promise<Address[]> {
    // Return known high-liquidity pool addresses
    // These should be populated from data/poolMetadata.json or similar
    
    // For now, return empty - pools will be discovered via discoverEvmPools
    // or added manually
    return [];
  }
  
  /**
   * Add a single EVM pool to the index
   */
  async addEvmPool(poolAddress: Address): Promise<boolean> {
    const poolLower = poolAddress.toLowerCase() as Address;
    
    // Skip if already indexed
    if (this.evmVenues.has(poolLower)) return false;
    
    try {
      // Check cache first
      let metadata = getPoolMetadata(poolLower);
      let traits: any;
      
      if (metadata) {
        traits = {
          family: metadata.stable !== undefined ? "univ2_solidly" : 
                  metadata.fee !== undefined ? "univ3" : "univ2",
          token0: metadata.token0,
          token1: metadata.token1,
          fee: metadata.fee,
          tickSpacing: metadata.tickSpacing,
          stable: metadata.stable,
        };
      } else {
        // Classify pool
        traits = await classifyPool(poolLower, { rpc: this.rpc, preferCache: true });
        
        // Cache the metadata
        setPoolMetadata(poolLower, {
          token0: traits.token0,
          token1: traits.token1,
          fee: traits.fee,
          tickSpacing: traits.tickSpacing,
          stable: traits.stable,
        });
      }
      
      // Find matching DEX profile
      const dexKey = this.findDexKeyForPool(poolLower, traits);
      if (!dexKey || !this.enabledDexes.has(dexKey)) {
        return false;
      }
      
      // Get token symbols
      const token0Sym = this.getTokenSymbol(traits.token0);
      const token1Sym = this.getTokenSymbol(traits.token1);
      
      // Get decimals
      const [token0Dec, token1Dec] = await Promise.all([
        this.getTokenDecimals(traits.token0),
        this.getTokenDecimals(traits.token1),
      ]);
      
      const venue: EvmVenue = {
        type: "evm",
        pool: poolLower,
        dexKey,
        family: traits.family as EvmDexFamily,
        token0: traits.token0.toLowerCase() as Address,
        token1: traits.token1.toLowerCase() as Address,
        token0Symbol: token0Sym,
        token1Symbol: token1Sym,
        token0Decimals: token0Dec,
        token1Decimals: token1Dec,
        fee: traits.fee,
        tickSpacing: traits.tickSpacing,
        stable: traits.stable,
      };
      
      this.evmVenues.set(poolLower, venue);
      
      // Add to reverse lookups
      this.addToPoolsByToken(venue.token0, poolLower);
      this.addToPoolsByToken(venue.token1, poolLower);
      
      return true;
    } catch (e) {
      // Classification failed - skip this pool
      console.warn(`[PoolIndex] Failed to classify pool ${poolLower}:`, e);
      return false;
    }
  }
  
  private findDexKeyForPool(pool: Address, traits: any): string | undefined {
    // Try to find factory match
    // For now, use traits.family to pick a default
    
    // In production, we'd query pool.factory() and match against ROUTER_PROFILES
    const familyProfiles = ROUTER_PROFILES.filter(p => p.family === traits.family);
    
    if (familyProfiles.length === 0) return undefined;
    
    // Pick first enabled profile for this family
    for (const profile of familyProfiles) {
      if (this.enabledDexes.has(profile.key)) {
        return profile.key;
      }
    }
    
    return undefined;
  }
  
  private addToPoolsByToken(token: Address, pool: Address): void {
    const tokenLower = token.toLowerCase();
    const existing = this.evmPoolsByToken.get(tokenLower) ?? new Set();
    existing.add(pool.toLowerCase());
    this.evmPoolsByToken.set(tokenLower, existing);
  }
  
  private getTokenSymbol(address: Address): string | undefined {
    const addrLower = address.toLowerCase() as Address;
    
    // Check known tokens
    for (const [sym, addr] of Object.entries(KNOWN_EVM_TOKENS)) {
      if (addr.toLowerCase() === addrLower) {
        return sym;
      }
    }
    
    // Check registry
    const coreMeta = this.registry.getByEvmAddress(addrLower);
    if (coreMeta) {
      return coreMeta.symbol;
    }
    
    return undefined;
  }
  
  private async getTokenDecimals(address: Address): Promise<number> {
    try {
      const decimals = await this.publicClient.readContract({
        address,
        abi: [{ name: "decimals", type: "function", inputs: [], outputs: [{ type: "uint8" }] }],
        functionName: "decimals",
      });
      return Number(decimals);
    } catch {
      return 18; // Default to 18
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // TOKEN MAP BUILDING
  // ─────────────────────────────────────────────────────────────────────────────
  
  private buildTokenMap(): void {
    // Add Core tokens
    for (const venue of this.coreVenues.values()) {
      this.ensureTokenInMap(venue.baseSym, venue.baseDecimals, "core");
      this.ensureTokenInMap(venue.quoteSym, venue.quoteDecimals, "core");
    }
    
    // Add EVM tokens
    for (const venue of this.evmVenues.values()) {
      if (venue.token0Symbol) {
        this.ensureTokenInMap(venue.token0Symbol, venue.token0Decimals, "evm", venue.token0);
      }
      if (venue.token1Symbol) {
        this.ensureTokenInMap(venue.token1Symbol, venue.token1Decimals, "evm", venue.token1);
      }
    }
    
    // Merge Core and EVM data for known tokens
    for (const [symbol, evmAddr] of Object.entries(KNOWN_EVM_TOKENS)) {
      const existing = this.tokenMap.get(symbol);
      if (existing && !existing.evmAddress) {
        existing.evmAddress = evmAddr;
      }
    }
  }
  
  private ensureTokenInMap(
    symbol: string,
    decimals: number,
    source: "core" | "evm",
    evmAddress?: Address
  ): void {
    let token = this.tokenMap.get(symbol);
    
    if (!token) {
      token = {
        symbol,
        isStable: STABLE_SYMBOLS.has(symbol),
      };
      this.tokenMap.set(symbol, token);
    }
    
    if (source === "core") {
      const coreMeta = this.registry.getBySymbol(symbol);
      if (coreMeta) {
        token.coreId = coreMeta.id;
        token.coreDecimals = coreMeta.decimals;
        if (coreMeta.evmAddress) {
          token.evmAddress = coreMeta.evmAddress;
        }
      }
    }
    
    if (source === "evm" && evmAddress) {
      token.evmAddress = evmAddress;
      token.evmDecimals = decimals;
    }
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // QUERY METHODS
  // ─────────────────────────────────────────────────────────────────────────────
  
  /**
   * Get all Core venues for a base token
   */
  getCoreVenuesForBase(baseSym: string): CoreVenue[] {
    return this.coreBySymbol.get(baseSym) ?? [];
  }
  
  /**
   * Get specific Core venue
   */
  getCoreVenue(baseSym: string, quoteSym: string): CoreVenue | undefined {
    return this.coreVenues.get(`${baseSym}/${quoteSym}`);
  }
  
  /**
   * Get all Core venues
   */
  getAllCoreVenues(): CoreVenue[] {
    return [...this.coreVenues.values()];
  }
  
  /**
   * Get EVM venues for a token
   */
  getEvmVenuesForToken(tokenAddress: Address): EvmVenue[] {
    const poolAddrs = this.evmPoolsByToken.get(tokenAddress.toLowerCase()) ?? new Set();
    return [...poolAddrs]
      .map(addr => this.evmVenues.get(addr))
      .filter((v): v is EvmVenue => v !== undefined);
  }
  
  /**
   * Get EVM venues for a token symbol
   */
  getEvmVenuesForSymbol(symbol: string): EvmVenue[] {
    const token = this.tokenMap.get(symbol);
    if (!token?.evmAddress) return [];
    return this.getEvmVenuesForToken(token.evmAddress);
  }
  
  /**
   * Get specific EVM venue
   */
  getEvmVenue(poolAddress: Address): EvmVenue | undefined {
    return this.evmVenues.get(poolAddress.toLowerCase() as Address);
  }
  
  /**
   * Get all EVM venues
   */
  getAllEvmVenues(): EvmVenue[] {
    return [...this.evmVenues.values()];
  }
  
  /**
   * Get unified token info
   */
  getToken(symbol: string): UnifiedToken | undefined {
    return this.tokenMap.get(symbol);
  }
  
  /**
   * Get all tokens
   */
  getAllTokens(): UnifiedToken[] {
    return [...this.tokenMap.values()];
  }
  
  /**
   * Get tokens that exist on both Core and EVM
   */
  getBridgeableTokens(): UnifiedToken[] {
    return [...this.tokenMap.values()].filter(
      t => t.coreId !== undefined && t.evmAddress !== undefined
    );
  }
  
  /**
   * Check if a token can be arbitraged across venues
   */
  isArbitrageable(symbol: string): { core: boolean; evm: boolean; bridge: boolean } {
    const token = this.tokenMap.get(symbol);
    const coreVenues = this.getCoreVenuesForBase(symbol);
    const evmVenues = token?.evmAddress ? this.getEvmVenuesForToken(token.evmAddress) : [];
    
    return {
      core: coreVenues.length > 1,           // Multiple Core pairs
      evm: evmVenues.length > 1,             // Multiple EVM pools
      bridge: coreVenues.length > 0 && evmVenues.length > 0, // Both sides
    };
  }
  
  // ─────────────────────────────────────────────────────────────────────────────
  // STATISTICS
  // ─────────────────────────────────────────────────────────────────────────────
  
  getStats(): {
    coreVenues: number;
    evmVenues: number;
    tokens: number;
    bridgeableTokens: number;
    dexBreakdown: Record<string, number>;
  } {
    const dexBreakdown: Record<string, number> = {};
    for (const venue of this.evmVenues.values()) {
      dexBreakdown[venue.dexKey] = (dexBreakdown[venue.dexKey] ?? 0) + 1;
    }
    
    return {
      coreVenues: this.coreVenues.size,
      evmVenues: this.evmVenues.size,
      tokens: this.tokenMap.size,
      bridgeableTokens: this.getBridgeableTokens().length,
      dexBreakdown,
    };
  }
}

// ═══════════════════════════════════════════════════════════════════════════════
// EXPORTS
// ═══════════════════════════════════════════════════════════════════════════════

export { KNOWN_EVM_TOKENS, STABLE_SYMBOLS };

