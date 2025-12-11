// packages/hypercore/src/exchangeSign.ts

// Re-export signing functions for backward compatibility
// New code should import from signing.ts directly

export { buildSignedAction, buildSignedOrderPayload, type HLSignature } from "./signing.js";
export type { HLSignature as SignedOrderPayload } from "./signing.js";
