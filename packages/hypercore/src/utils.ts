import { z } from "zod";

// ---------- L2 parsing ----------

const L2Level = z.object({
  px: z.string(),   // price as string
  sz: z.string(),   // size as string
  n: z.number().optional()
});

const L2Book = z.object({
  coin: z.string(),          // e.g., "@107"
  time: z.number().optional(),
  levels: z.tuple([ z.array(L2Level), z.array(L2Level) ]) // [bids, asks]
});

export type ParsedBBA = { bidPx: number; askPx: number; midPx: number; ts: number };

export function parseBestBidAsk(raw: unknown): ParsedBBA | null {
  const p = L2Book.safeParse(raw);
  if (!p.success) return null;
  
  const [bids, asks] = p.data.levels;
  const bestBid = bids?.[0]?.px ? Number(bids[0].px) : NaN;
  const bestAsk = asks?.[0]?.px ? Number(asks[0].px) : NaN;
  
  if (!Number.isFinite(bestBid) || !Number.isFinite(bestAsk) || bestBid <= 0 || bestAsk <= 0) {
    return null;
  }
  
  return { 
    bidPx: bestBid, 
    askPx: bestAsk, 
    midPx: (bestBid + bestAsk) / 2, 
    ts: Date.now() 
  };
}

// ---------- decimals & bigint ----------

export function strToScaledBigInt(x: string, decimals: number): bigint {
  // Convert a decimal string to bigint with `decimals` fractional digits.
  // Example: "15.11716524", decimals 6 → 15117165n (scaled, rounded)
  if (!x || x === "0" || x === "0.0") return 0n;
  
  const [i, f = ""] = x.split(".");
  const frac = (f + "0".repeat(decimals)).slice(0, decimals);
  const s = `${i}${frac}`.replace(/^(-?)0+(?=\d)/, "$1"); // keep sign, strip leading zeros
  return BigInt(s || "0");
}

export function roundToDecimals(x: number, decimals: number): string {
  // Round to `decimals` and trim trailing zeros
  const s = x.toFixed(Math.max(0, decimals));
  return s.replace(/\.?0+$/, "");
}

// Max 5 sig figs for price (Core validation); clamp decimals to (8 - szDecimals)
export function formatPrice(px: number, maxSig = 5, maxDecimals = 8): string {
  if (!Number.isFinite(px) || px <= 0) {
    throw new Error(`Invalid price: ${px}`);
  }
  
  // Format to maxSig significant digits, then cap decimals
  const sig = Number(px.toPrecision(maxSig));
  const s = sig.toString();
  const [, frac = ""] = s.split(".");
  const decimals = Math.min(frac.length, maxDecimals);
  return roundToDecimals(sig, decimals);
}

// Enforce lot size (szDecimals)
export function formatSize(sz: number, szDecimals: number): string {
  if (!Number.isFinite(sz) || sz < 0) {
    throw new Error(`Invalid size: ${sz}`);
  }
  return roundToDecimals(sz, szDecimals);
}

// ---------- IDs ----------

// assetId = 10000 + pairIndex (pair "@107" -> assetId 10107)
export function assetIdFromPairIndex(pairIndex: number): number {
  return 10000 + pairIndex;
}

