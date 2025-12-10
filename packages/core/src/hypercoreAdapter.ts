import { MarketData, OrderSvc, CoreBridge, TokenRegistry, CoreHttp, endpoints, formatPrice, formatSize } from "@arb/hypercore";
import type { ICoreMarketData, ICoreOrderExecutor, IBridgeAdapter } from "./types.js";

export function createHyperCoreBindings(pk: `0x${string}`, net: "mainnet" | "testnet" = "mainnet") {
  const { rest } = endpoints(net);
  const infoUrl = `${rest}/info`;
  const exchangeUrl = `${rest}/exchange`;
  const http = new CoreHttp(infoUrl, exchangeUrl);
  const registry = new TokenRegistry(http);
  const market = new MarketData(http);
  const orders = new OrderSvc(pk);
  const bridge = new CoreBridge(pk);

  // Ensure registry is loaded before use
  let registryLoaded = false;
  const ensureRegistry = async () => {
    if (!registryLoaded) {
      await registry.load();
      registryLoaded = true;
    }
  };

  const marketApi: ICoreMarketData = {
    bestBidAsk: async (baseSym, quoteSym) => {
      await ensureRegistry();
      const pair = registry.requirePairBySymbols(baseSym, quoteSym);
      return market.bestBidAsk({ 
        baseId: pair.baseId, 
        quoteId: pair.quoteId, 
        pairIndex: pair.pairIndex 
      });
    }
  };

  const execApi: ICoreOrderExecutor = {
    placeIOC: async (p) => {
      await ensureRegistry();
      const pair = registry.requirePairBySymbols(p.baseSym, p.quoteSym);
      const baseToken = registry.requireBySymbol(p.baseSym);
      const quoteToken = registry.requireBySymbol(p.quoteSym);
      
      const szDecimals = baseToken.decimals;
      const maxPriceDecimals = 8 - szDecimals;
      
      let limitPx: number;
      let sz: number;
      
      // Determine price and size
      if (p.limitPx !== undefined && p.sz !== undefined) {
        // Manual: use provided price and size
        limitPx = p.limitPx;
        sz = p.sz;
      } else if (p.quoteAmount !== undefined) {
        // Auto-calculate from quote amount
        const bba = await market.bestBidAsk({
          baseId: pair.baseId,
          quoteId: pair.quoteId,
          pairIndex: pair.pairIndex
        });
        
        if (p.side === "buy") {
          // Buy: use ask price, ensure it crosses
          limitPx = bba.askPx;
          
          // Format price
          try {
            limitPx = Number(formatPrice(limitPx, 5, maxPriceDecimals));
          } catch {
            // Fallback
          }
          
          // Ensure price crosses ask for IOC
          const minIncrement = 1 / Math.pow(10, maxPriceDecimals);
          if (limitPx < bba.askPx) {
            limitPx = Math.ceil(bba.askPx / minIncrement) * minIncrement;
            try {
              limitPx = Number(formatPrice(limitPx, 5, maxPriceDecimals));
            } catch {
              // Keep as-is
            }
            if (limitPx < bba.askPx) {
              limitPx = bba.askPx;
            }
          }
        } else {
          // Sell: use bid price, ensure it crosses
          limitPx = bba.bidPx;
          
          // Format price
          try {
            limitPx = Number(formatPrice(limitPx, 5, maxPriceDecimals));
          } catch {
            // Fallback
          }
          
          // Ensure price crosses bid for IOC
          const minIncrement = 1 / Math.pow(10, maxPriceDecimals);
          if (limitPx > bba.bidPx) {
            limitPx = Math.floor(bba.bidPx / minIncrement) * minIncrement;
            try {
              limitPx = Number(formatPrice(limitPx, 5, maxPriceDecimals));
            } catch {
              // Keep as-is
            }
            if (limitPx > bba.bidPx) {
              limitPx = bba.bidPx;
            }
          }
        }
        
        // Calculate size from quote amount
        sz = p.quoteAmount / limitPx;
        try {
          sz = Number(formatSize(sz, szDecimals));
        } catch {
          sz = Math.round(sz * Math.pow(10, szDecimals)) / Math.pow(10, szDecimals);
        }
      } else {
        throw new Error("Either provide limitPx+sz or quoteAmount");
      }
      
      // Ensure minimum order value ($10) after formatting
      const ensureMinValue = p.ensureMinValue !== false; // Default true
      if (ensureMinValue) {
        const minQuoteValue = 10;
        let orderValue = limitPx * sz;
        
        if (orderValue < minQuoteValue) {
          // Round up size to meet minimum
          sz = Math.ceil((minQuoteValue / limitPx) * Math.pow(10, szDecimals)) / Math.pow(10, szDecimals);
          try {
            sz = Number(formatSize(sz, szDecimals));
          } catch {
            // Keep as-is
          }
          orderValue = limitPx * sz;
          
          // Final validation
          if (orderValue < minQuoteValue) {
            throw new Error(
              `Order value ${orderValue.toFixed(2)} is below minimum ${minQuoteValue} USD. ` +
              `Adjust size or quoteAmount.`
            );
          }
        }
      }
      
      return orders.placeLimitIOC({ 
        assetId: pair.assetId, 
        isBuy: p.side === "buy", 
        limitPx, 
        sz,
        szDecimals: baseToken.decimals,
        tif: "IOC"
      });
    },
    waitFill: (oid, t) => orders.waitFill(oid, t ?? 5000),
    cancel: (p) => orders.cancel(p.assetId, p.orderId)
  };

  const bridgeApi: IBridgeAdapter = {
    coreToEvm: async (p) => {
      await ensureRegistry();
      const token = registry.requireBySymbol(p.tokenSym);
      // Legacy bridge expects different params; use new CoreEvmBridge if needed
      // For now, return placeholder - use hypercoreBridgeAdapter for full functionality
      throw new Error("Use createCoreBridgeAdapter from hypercoreBridgeAdapter for Core→EVM bridging");
    },
    evmToCore: undefined // Not implemented in legacy adapter, use hypercoreBridgeAdapter instead
  };

  return { registry, marketApi, execApi, bridgeApi };
}
