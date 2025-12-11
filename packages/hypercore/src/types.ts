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

// WebSocket types
export interface WsSubscription {
  type: string;
  [key: string]: unknown;
}

export interface WsMessage {
  channel: string;
  data?: unknown;
  isSnapshot?: boolean;
  id?: number;
  error?: string;
}

export interface WsPostRequest {
  method: "post";
  id: number;
  body: Record<string, unknown>;
}

export interface WsPostResponse extends WsMessage {
  channel: "post";
  id: number;
  data?: unknown;
  error?: string;
}

export interface WsSpotClearinghouseStateMessage extends WsMessage {
  channel: "spotClearinghouseState";
  data: {
    balances?: Array<{
      coin?: string;
      token: number;
      total: string;
      hold: string;
      entryNtl?: string;
    }>;
  };
}

export interface WsAllMidsMessage extends WsMessage {
  channel: "allMids";
  data: Record<string, string>; // "@0": "price", "@1": "price", ...
}

export interface WsL2BookMessage extends WsMessage {
  channel: "l2Book";
  data: {
    coin?: string;
    levels?: Array<[string, string]>; // [price, size]
    time?: number;
  };
}

export interface WsUserFillsMessage extends WsMessage {
  channel: "userFills";
  data: Array<{
    oid?: number;
    cloid?: string;
    orderId?: string;
    sz?: string | number;
    px?: string | number;
    time?: number;
    [key: string]: unknown;
  }>;
}
