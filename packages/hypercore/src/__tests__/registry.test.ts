import { describe, it, expect, beforeEach, vi } from "vitest";
import { TokenRegistry } from "../registry.js";
import { assetIdFromPairIndex } from "../utils.js";
import { CoreHttp } from "../http.js";

describe("TokenRegistry", () => {
  it("should calculate assetId correctly", () => {
    expect(assetIdFromPairIndex(0)).toBe(10000);
    expect(assetIdFromPairIndex(107)).toBe(10107);
    expect(assetIdFromPairIndex(255)).toBe(10255);
  });
  
  // Note: Full registry tests require mocking HTTP calls
  // This is tested implicitly through integration tests in core-canary
});
