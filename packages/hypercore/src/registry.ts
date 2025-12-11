import { CoreHttp } from "./http.js";

export interface TokenMeta {
  id: number;           // Token index
  tokenId?: string | number;  // Token ID from spotMeta (used for spotSend) - can be hex string or number
  symbol: string;
  decimals: number;
  evmAddress?: `0x${string}` | null;
}

export interface PairMeta {
  baseId: number;        // Token index in tokens array
  quoteId: number;       // Token index in tokens array  
  pairIndex: number;     // Index in universe array
  assetId: number;       // Spot asset ID for orders: 10000 + pairIndex
  baseSym: string;       // Base token symbol (e.g., "HYPE")
  quoteSym: string;      // Quote token symbol (e.g., "USDC")
  name: string;          // Original pair name or "@N"
}

export class TokenRegistry {
  private byId = new Map<number, TokenMeta>();
  private bySymbol = new Map<string, TokenMeta>();
  private byEvm = new Map<`0x${string}`, TokenMeta>();
  private pairsBySymbol = new Map<string, PairMeta>();
  private pairsByIndex = new Map<number, PairMeta>();

  constructor(private http: CoreHttp) {}

  async load(spotMeta?: any): Promise<void> {
    // Use provided spotMeta (from daemon) or fetch via HTTP
    const meta = spotMeta ?? await this.http.info<any>({ type: "spotMeta" });
    
    // Response: { tokens: [...], universe: [...] }
    const pairsData = meta?.universe ?? [];
    const tokensData = meta?.tokens ?? [];
    
    // Build token metadata map from tokens array
    // Token structure: {name, szDecimals, weiDecimals, index, tokenId, isCanonical, evmContract, fullName}
    const tokenMetadata = new Map<number, { symbol: string; decimals: number; tokenId?: number; evmAddress?: `0x${string}` | null }>();
    for (const token of tokensData) {
      // token.index is the token index (0, 1, 2, ...), not the tokenId
      const index = Number(token.index ?? 0);
      // tokenId can be a string (hex) or number - preserve as string if possible
      const tokenId = token.tokenId !== undefined 
        ? (typeof token.tokenId === 'string' ? token.tokenId : String(token.tokenId))
        : undefined;
      const symbol = String(token.name ?? "");
      const decimals = Number(token.szDecimals ?? 6);
      const evmAddr = token?.evmContract ?? null;
      // evmContract can be a string address or an object with {address, evm_extra_wei_decimals}
      const evmAddress = evmAddr 
        ? (typeof evmAddr === 'string' 
            ? (evmAddr as `0x${string}`)
            : (evmAddr as any)?.address as `0x${string}`)
        : null;
      tokenMetadata.set(index, { symbol, decimals, tokenId, evmAddress });
      if (symbol) {
        tokenMetadata.set(index, { symbol, decimals, tokenId, evmAddress });
      }
    }
    
    // Extract token info from pairs (pairs have token IDs)
    this.byId.clear(); 
    this.bySymbol.clear();
    this.byEvm.clear();
    
    // Known tokens: 0 = USDC (common quote token)
    this.byId.set(0, { id: 0, symbol: "USDC", decimals: 6, evmAddress: null });
    this.bySymbol.set("USDC", { id: 0, symbol: "USDC", decimals: 6, evmAddress: null });
    
    for (const pair of pairsData) {
      const tokens = pair.tokens ?? [];
      const baseId = Number(tokens[0] ?? 0);
      const quoteId = Number(tokens[1] ?? 0);
      const pairName = String(pair.name ?? "");
      const pairIndex = Number(pair.index ?? pairsData.indexOf(pair));
      
      // Calculate spot asset ID: 10000 + pairIndex (per Asset IDs doc)
      const assetId = 10000 + pairIndex;
      
      // Get token metadata for base and quote
      const baseMeta = tokenMetadata.get(baseId);
      const quoteMeta = tokenMetadata.get(quoteId);
      
      // Register tokens from metadata first
      if (baseMeta && !this.bySymbol.has(baseMeta.symbol)) {
        const meta = { id: baseId, tokenId: baseMeta.tokenId, ...baseMeta };
        this.byId.set(baseId, meta);
        this.bySymbol.set(baseMeta.symbol, meta);
        if (baseMeta.evmAddress) {
          this.byEvm.set((baseMeta.evmAddress.toLowerCase() as `0x${string}`), meta);
        }
      }
      if (quoteMeta && !this.bySymbol.has(quoteMeta.symbol)) {
        const meta = { id: quoteId, tokenId: quoteMeta.tokenId, ...quoteMeta };
        this.byId.set(quoteId, meta);
        this.bySymbol.set(quoteMeta.symbol, meta);
        if (quoteMeta.evmAddress) {
          this.byEvm.set((quoteMeta.evmAddress.toLowerCase() as `0x${string}`), meta);
        }
      }
      
      // Determine base and quote symbols
      const baseSymbol = baseMeta?.symbol ?? `Token${baseId}`;
      const quoteSymbol = quoteMeta?.symbol ?? `Token${quoteId}`;
      
      // Build PairMeta
      const pairMeta: PairMeta = {
        baseId,
        quoteId,
        pairIndex,
        assetId,
        baseSym: baseSymbol,
        quoteSym: quoteSymbol,
        name: pairName || `${baseSymbol}/${quoteSymbol}`
      };
      
      // Store by index
      this.pairsByIndex.set(pairIndex, pairMeta);
      
      // Store by symbol pair - use explicit name if available, otherwise constructed
      if (pairName && pairName.includes("/")) {
        // Pair has explicit name like "PURR/USDC"
        this.pairsBySymbol.set(pairName, pairMeta);
      } else {
        // Pair has "@N" name - reconstruct from token metadata
        const constructedName = `${baseSymbol}/${quoteSymbol}`;
        this.pairsBySymbol.set(constructedName, pairMeta);
      }
    }
    
    // Also register all tokens from metadata
    for (const [id, meta] of tokenMetadata.entries()) {
      if (!this.byId.has(id) && meta.symbol) {
        const tokenMeta = { id, tokenId: meta.tokenId, ...meta };
        this.byId.set(id, tokenMeta);
        this.bySymbol.set(meta.symbol, tokenMeta);
        if (meta.evmAddress) {
          this.byEvm.set((meta.evmAddress.toLowerCase() as `0x${string}`), tokenMeta);
        }
      }
    }
  }

  getById(id: number) { return this.byId.get(id); }
  getBySymbol(sym: string) { return this.bySymbol.get(sym); }
  requireBySymbol(sym: string) {
    const m = this.getBySymbol(sym);
    if (!m) throw new Error(`Token not found: ${sym}`);
    return m;
  }
  
  getByEvmAddress(addr: `0x${string}`) {
    return this.byEvm.get(addr.toLowerCase() as `0x${string}`);
  }
  
  requireByEvmAddress(addr: `0x${string}`) {
    const m = this.getByEvmAddress(addr);
    if (!m) throw new Error(`No Core token linked to EVM address ${addr}`);
    return m;
  }
  
  getPairByIndex(idx: number): PairMeta | undefined {
    return this.pairsByIndex.get(idx);
  }
  
  getPairBySymbols(base: string, quote: string): PairMeta | undefined {
    return this.pairsBySymbol.get(`${base}/${quote}`);
  }
  
  requirePairBySymbols(base: string, quote: string): PairMeta {
    const pair = this.getPairBySymbols(base, quote);
    if (!pair) throw new Error(`Pair not found: ${base}/${quote}`);
    return pair;
  }
  
  // Legacy alias for backwards compatibility
  getPair(baseSymbol: string, quoteSymbol: string): PairMeta | undefined {
    return this.getPairBySymbols(baseSymbol, quoteSymbol);
  }

  // New methods for orchestrator
  getTokenBySymbol(sym: string): { index: number; name: string; szDecimals: number } | undefined {
    const token = this.getBySymbol(sym);
    if (!token) return undefined;
    return { index: token.id, name: token.symbol, szDecimals: token.decimals };
  }

  pairsForBase(base: string): Array<{ index: number; base: string; quote: string; assetId: number }> {
    const out: Array<{ index: number; base: string; quote: string; assetId: number }> = [];
    for (const pair of this.pairsBySymbol.values()) {
      if (pair.baseSym === base) {
        out.push({
          index: pair.pairIndex,
          base: pair.baseSym,
          quote: pair.quoteSym,
          assetId: pair.assetId
        });
      }
    }
    return out;
  }

  pairsForSymbol(sym: string): Array<{ index: number; base: string; quote: string; assetId: number }> {
    const out: Array<{ index: number; base: string; quote: string; assetId: number }> = [];
    for (const pair of this.pairsBySymbol.values()) {
      if (pair.baseSym === sym || pair.quoteSym === sym) {
        out.push({
          index: pair.pairIndex,
          base: pair.baseSym,
          quote: pair.quoteSym,
          assetId: pair.assetId
        });
      }
    }
    return out;
  }

  /**
   * Load registry with daemon fallback.
   * Tries daemon first if available, falls back to HTTP.
   */
  async loadWithDaemon(daemon?: { getSpotMeta: () => Promise<any> }): Promise<void> {
    if (daemon) {
      try {
        const spotMeta = await daemon.getSpotMeta();
        if (spotMeta) {
          await this.load(spotMeta);
          return;
        }
      } catch (e) {
        // Fall through to HTTP
        if (process.env.LOG_LEVEL === "debug" || process.env.ORDER_DIAG) {
          console.log(JSON.stringify({ event: "registry_fallback_http", reason: "error", error: String(e) }));
        }
      }
    }
    // Fallback to HTTP
    await this.load();
  }
}
