// packages/hypercore/src/signing.ts

// Extract the exact signing logic used by ExchangeClient.order() to enable client-side signing.

import type { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";

export type HLSignature = { r: string; s: string; v: string } | string;

/**
 * Intercept HTTP request from ExchangeClient.order() to extract signed payload.
 * This works by wrapping HttpTransport to capture the request body.
 */
export async function extractSignedPayloadFromOrder(
  client: ExchangeClient,
  action: any
): Promise<{ action: any; nonce: number; signature: HLSignature; vaultAddress?: string }> {
  return new Promise((resolve, reject) => {
    const originalTransport = (client as any).transport;
    if (!originalTransport || typeof originalTransport.request !== "function") {
      reject(new Error("transport_not_interceptable"));
      return;
    }

    // Wrap the transport's request method
    const originalRequest = originalTransport.request.bind(originalTransport);
    let intercepted = false;
    let capturedBody: any = null;

    (originalTransport as any).request = async function(...args: any[]) {
      if (intercepted) {
        // Restore original and call it
        (originalTransport as any).request = originalRequest;
        return originalRequest.apply(this, args);
      }

      intercepted = true;
      
      // The request body is typically in args[1] or args[0].body
      for (const arg of args) {
        if (typeof arg === "object" && arg !== null) {
          if (arg.body) {
            capturedBody = typeof arg.body === "string" ? JSON.parse(arg.body) : arg.body;
            break;
          } else if (arg.action || arg.nonce || arg.signature) {
            capturedBody = arg;
            break;
          }
        }
      }

      if (capturedBody && capturedBody.action && capturedBody.nonce && capturedBody.signature) {
        // Restore original before resolving
        (originalTransport as any).request = originalRequest;
        resolve({
          action: capturedBody.action,
          nonce: capturedBody.nonce,
          signature: capturedBody.signature,
          vaultAddress: capturedBody.vaultAddress
        });
        // Don't actually send the request - we just wanted the signed payload
        return Promise.resolve({ status: "ok", response: { type: "order", data: { statuses: [] } } });
      }

      // Restore and continue
      (originalTransport as any).request = originalRequest;
      return originalRequest.apply(this, args);
    };

    // Trigger the order() call which will use our intercepted transport
    (client as any).order({ orders: action.orders, grouping: action.grouping })
      .then(() => {
        // If we get here without intercepting, restore and reject
        (originalTransport as any).request = originalRequest;
        reject(new Error("failed_to_intercept_request"));
      })
      .catch((e: any) => {
        (originalTransport as any).request = originalRequest;
        // If we already resolved, ignore this error
        if (!intercepted || !capturedBody) {
          reject(new Error(`order_call_failed: ${e?.message ?? String(e)}`));
        }
      });
  });
}

/**
 * Build signed action signature using ExchangeClient's internal signer.
 * This extracts the signing method that ExchangeClient.order() uses internally.
 */
export async function buildSignedAction(
  client: ExchangeClient,
  action: any,
  nonce: number
): Promise<HLSignature> {
  const clientAny = client as any;
  
  // Diagnostic: log available methods if ORDER_DIAG is set
  if (process.env.ORDER_DIAG) {
    const methods = Object.getOwnPropertyNames(Object.getPrototypeOf(clientAny))
      .filter(name => typeof clientAny[name] === "function" && name !== "constructor");
    const props = Object.keys(clientAny).filter(key => typeof clientAny[key] === "function");
    console.log(JSON.stringify({
      event: "exchange_client_inspect",
      prototypeMethods: methods,
      instanceMethods: props,
      hasWallet: !!clientAny.wallet,
      walletType: clientAny.wallet ? typeof clientAny.wallet : null
    }));
  }
  
  // Try direct signAction method
  if (typeof clientAny.signAction === "function") {
    try {
      return await clientAny.signAction(action, nonce);
    } catch {
      try {
        return await clientAny.signAction(action);
      } catch (e) {
        throw new Error(`signAction failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  
  // Try sign method
  if (typeof clientAny.sign === "function") {
    try {
      return await clientAny.sign({ action, nonce });
    } catch (e) {
      throw new Error(`sign failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  
  // Try via wallet property
  if (clientAny.wallet) {
    if (typeof clientAny.wallet.signAction === "function") {
      try {
        return await clientAny.wallet.signAction(action, nonce);
      } catch {
        try {
          return await clientAny.wallet.signAction(action);
        } catch (e) {
          throw new Error(`wallet.signAction failed: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    }
    if (typeof clientAny.wallet.sign === "function") {
      try {
        return await clientAny.wallet.sign({ action, nonce });
      } catch (e) {
        throw new Error(`wallet.sign failed: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }
  
  // Try private fields
  const privateFields = ['_signAction', '_signer', 'signer', '_wallet', '_client'];
  for (const field of privateFields) {
    if (clientAny[field]) {
      if (typeof clientAny[field].signAction === "function") {
        try {
          return await clientAny[field].signAction(action, nonce);
        } catch {
          try {
            return await clientAny[field].signAction(action);
          } catch (e) {
            continue; // Try next field
          }
        }
      }
      if (typeof clientAny[field].sign === "function") {
        try {
          return await clientAny[field].sign({ action, nonce });
        } catch (e) {
          continue; // Try next field
        }
      }
    }
  }
  
  // Try prototype methods
  const proto = Object.getPrototypeOf(clientAny);
  if (proto) {
    if (typeof proto.signAction === "function") {
      try {
        return await proto.signAction.call(clientAny, action, nonce);
      } catch {
        try {
          return await proto.signAction.call(clientAny, action);
        } catch (e) {
          // Continue
        }
      }
    }
  }
  
  // Last resort: try to access via constructor
  const Constructor = clientAny.constructor;
  if (Constructor && Constructor.prototype) {
    if (typeof Constructor.prototype.signAction === "function") {
      try {
        return await Constructor.prototype.signAction.call(clientAny, action, nonce);
      } catch {
        try {
          return await Constructor.prototype.signAction.call(clientAny, action);
        } catch (e) {
          // Continue
        }
      }
    }
  }
  
  // Final fallback: intercept the HTTP request from order()
  try {
    const payload = await extractSignedPayloadFromOrder(client, action);
    return payload.signature;
  } catch (e) {
    throw new Error(`signer_not_exposed_on_exchange_client: signAction/sign not found via any access pattern, interception also failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * Build the complete signed payload for Hyperliquid /exchange endpoint.
 */
export async function buildSignedOrderPayload(
  client: ExchangeClient,
  action: any,
  opts?: { nonce?: number; vaultAddress?: `0x${string}` | string }
): Promise<{ action: any; nonce: number; signature: HLSignature; vaultAddress?: `0x${string}` | string }> {
  const nonce = opts?.nonce ?? Date.now();
  
  // Try direct signing first
  try {
    const signature = await buildSignedAction(client, action, nonce);
    
    // If signature is a full payload object (not just {r,s,v}), extract it
    if (signature && typeof signature === "object" && !("r" in signature) && "action" in signature && "signature" in signature) {
      const payload = signature as any;
      return {
        action: payload.action,
        nonce: payload.nonce ?? nonce,
        signature: payload.signature,
        vaultAddress: payload.vaultAddress ?? opts?.vaultAddress,
      };
    }
    
    return {
      action,
      nonce,
      signature,
      vaultAddress: opts?.vaultAddress,
    };
  } catch (e) {
    // If direct signing fails, try intercepting the order() call
    try {
      return await extractSignedPayloadFromOrder(client, action);
    } catch (e2) {
      throw new Error(`buildSignedOrderPayload failed: ${e instanceof Error ? e.message : String(e)}, interception: ${e2 instanceof Error ? e2.message : String(e2)}`);
    }
  }
}
