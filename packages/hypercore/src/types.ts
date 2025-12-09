export type HexAddr = `0x${string}`;

export interface CorePairIds {
  baseId: number;    // Core token index/id
  quoteId: number;
  pairIndex?: number; // Optional: spot pair index in universe (for market queries)
}

export interface BestBidAsk {
  bidPx: number;
  askPx: number;
  midPx: number;
  ts: number;
}

export interface CoreBalance {
  tokenId: number;
  free: bigint;
  hold: bigint;
  total: bigint;
  symbol: string;
  decimals: number;
}

export type OrderSide = "buy" | "sell";

export type Tif = "IOC" | "GTC";

export interface PlaceLimitParams {
  assetId: number;     // Spot asset ID: 10000 + pair.index (NOT token ID!)
  isBuy: boolean;
  limitPx: number;
  sz: number;          // size in base units (decimalized by Core)
  szDecimals: number;  // szDecimals of base token (for formatting)
  tif?: Tif;
  expiresAfterMs?: number; // default small for IOC
}

export interface PlaceResult {
  ok: boolean;
  orderId?: string;
  err?: string;
}

export interface FillResult {
  filledSz: number;
  avgPx: number;
  ts: number;
}

export interface CoreBridgeResult {
  txHash: string;
}
