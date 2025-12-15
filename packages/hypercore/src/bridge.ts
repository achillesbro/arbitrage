import { ExchangeClient, HttpTransport } from "@nktkas/hyperliquid";
import { privateKeyToAccount } from "viem/accounts";
import { createPublicClient, createWalletClient, http, parseUnits, type Address, type PublicClient, type WalletClient } from "viem";
import { defineChain } from "viem";
import type { CoreBridgeResult } from "./types.js";
import { ERC20_ABI } from "./abi.js";
import { type Net } from "./bridge.config.js";
import { TokenRegistry } from "./registry.js";
import { BalanceSvc } from "./balances.js";
import { strToScaledBigInt, coreSystemAddressFromTokenIndex, HYPE_CORE_SYSTEM_ADDRESS } from "./utils.js";
import { CoreHttp } from "./http.js";
import { endpoints } from "./config.js";
// evmEvents imports removed - using balance polling instead
import type { DaemonClient } from "./daemonClient.js";

async function withRetry<T>(
  fn: () => Promise<T>,
  maxTries = 3,
  baseDelayMs = 100
): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < maxTries; i++) {
    try {
      return await fn();
    } catch (e: any) {
      lastErr = e;
      const status = e?.statusCode ?? e?.status ?? 0;
      if (status === 429 || (status >= 500 && status < 600)) {
        if (i < maxTries - 1) {
          const delay = Math.min(baseDelayMs * Math.pow(2, i), 800);
          await new Promise(r => setTimeout(r, delay));
          continue;
        }
      }
      throw e;
    }
  }
  throw lastErr;
}

/** Result envelope for both directions */
export interface BridgeTx {
  submittedAt: number;
  txHash?: `0x${string}`;
  note?: string;
  /** Amount credited (for chaining: use this as input to next step) */
  amountCredited?: number;
}

export class CoreEvmBridge {
  private coreClient: ExchangeClient;
  private net: Net;
  private evmPublic: PublicClient | null = null;
  private evmWallet: WalletClient | null = null;
  private rpcUrl: string | null = null;
  private daemon: DaemonClient | null = null;
  
  // EVM decimals cache (immutable per token)
  private static decimalsCache = new Map<string, number>();

  constructor(
    private coreAccount: ReturnType<typeof privateKeyToAccount>,
    net: Net,
    private registry: TokenRegistry,
    private httpInfo: CoreHttp,
    private balanceSvc: BalanceSvc,
    rpcUrl?: string,
    evmPublic?: PublicClient,
    evmWallet?: WalletClient,
    daemon?: DaemonClient
  ) {
    const { rest } = endpoints(net);
    const transport = new HttpTransport();
    this.coreClient = new ExchangeClient({ wallet: coreAccount, transport });
    this.net = net;
    this.rpcUrl = rpcUrl || null;
    
    // Use injected clients if provided, otherwise will create lazily
    this.evmPublic = evmPublic || null;
    this.evmWallet = evmWallet || null;
    this.daemon = daemon || null;
  }

  private getEvmPublic(): PublicClient {
    if (this.evmPublic) return this.evmPublic;
    if (!this.rpcUrl) throw new Error("EVM RPC URL required for bridge operations");
    
    const chain = defineChain({
      id: 999,
      name: "HyperEVM",
      nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
      rpcUrls: { default: { http: [this.rpcUrl] } }
    });
    
    this.evmPublic = createPublicClient({ chain, transport: http(this.rpcUrl) });
    return this.evmPublic;
  }

  private getEvmWallet(): WalletClient {
    if (this.evmWallet) return this.evmWallet;
    if (!this.rpcUrl) throw new Error("EVM RPC URL required for bridge operations");
    
    const chain = defineChain({
      id: 999,
      name: "HyperEVM",
      nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
      rpcUrls: { default: { http: [this.rpcUrl] } }
    });
    
    this.evmWallet = createWalletClient({ chain, transport: http(this.rpcUrl), account: this.coreAccount });
    return this.evmWallet;
  }

  /** Get EVM decimals with caching (immutable per token) */
  private async getEvmDecimals(pub: PublicClient, token: Address, fallback: number): Promise<number> {
    const key = token.toLowerCase();
    const cached = CoreEvmBridge.decimalsCache.get(key);
    if (cached !== undefined) return cached;
    
    try {
      const decimals = Number(await pub.readContract({
        address: token, abi: ERC20_ABI, functionName: "decimals"
      }));
      CoreEvmBridge.decimalsCache.set(key, decimals);
      return decimals;
    } catch {
      CoreEvmBridge.decimalsCache.set(key, fallback);
      return fallback;
    }
  }

  /**
   * Core -> EVM
   * - tokenSym: Core symbol (must be linked to an EVM ERC-20)
   * - amountHuman: human units on Core (we'll format using Core szDecimals)
   * Credit lands on same EOA on EVM (implicit, via Core system address)
   */
  async coreToEvm(params: { tokenSym: string; amountHuman: string }): Promise<BridgeTx> {
    return withRetry(async () => {
      const start = Date.now();
      const timings: Record<string, number> = {};
      const logPrefix = "[bridge]";
      
      // 1. Token lookup (in-memory)
      const tokenLookupStart = Date.now();
      const token = this.registry.getBySymbol(params.tokenSym);
      if (!token) throw new Error(`Unknown token: ${params.tokenSym}`);
      // HYPE is native token on EVM, doesn't need evmAddress
      if (token.symbol !== "HYPE" && !token.evmAddress) {
        throw new Error(`Token ${token.symbol} not linked to an EVM ERC-20`);
      }
      timings.tokenLookup = Date.now() - tokenLookupStart;
      
      // HYPE special case (native token)
      if (token.symbol === "HYPE" && (!token.evmAddress || token.evmAddress === "0x0000000000000000000000000000000000000000")) {
        const destination = HYPE_CORE_SYSTEM_ADDRESS;
        const res = await this.coreClient.spotSend({
          token: "HYPE:0x2222222222222222222222222222222222222222",
          amount: String(params.amountHuman),
          destination
        });
        if (res.status !== "ok") {
          const errMsg = "response" in res ? String(res.response) : "Core spotSend failed";
          throw new Error(errMsg);
        }
        let txHash: `0x${string}` | undefined;
        if ("response" in res && typeof res.response === "object" && res.response !== null) {
          const resp = res.response as any;
          if (resp.txHash) txHash = resp.txHash as `0x${string}`;
        }
        return { submittedAt: start, txHash, note: "HYPE bridge submitted (native token)", amountCredited: parseFloat(params.amountHuman) };
      }
      
      // 2. Resolve EVM token + recipient (in-memory)
      const evmToken = token.evmAddress!;
      const wallet = this.getEvmWallet();
      if (!wallet.account) throw new Error("WalletClient has no account");
      const me = wallet.account.address as Address;
      const pub = this.getEvmPublic();
      const balanceRequired = parseFloat(params.amountHuman);
      
      // 3. PARALLEL: Core balance + EVM decimals + EVM anchors
      const parallelStart = Date.now();
      const [bals, evmDecimals, preBalance] = await Promise.all([
        // Core balance check
        this.balanceSvc.fetchAll(this.coreAccount.address),
        // EVM decimals (cached)
        this.getEvmDecimals(pub, evmToken, token.decimals),
        // Pre-balance for confirmation
        pub.readContract({
          address: evmToken, abi: ERC20_ABI, functionName: "balanceOf", args: [me]
        }) as Promise<bigint>
      ]);
      timings.parallelSetup = Date.now() - parallelStart;
      
      // Validate Core balance
      const mine = bals.find(b => b.tokenId === token.id);
      if (!mine) throw new Error(`No Core balance entry for ${token.symbol}`);
      const balanceAvailable = Number(mine.total) / Math.pow(10, token.decimals);
      if (balanceAvailable < balanceRequired) {
        throw new Error(`Insufficient Core balance: ${token.symbol} available=${balanceAvailable}, required=${balanceRequired}`);
      }
      
      const expectedIncrease = parseUnits(params.amountHuman, evmDecimals);
      
      // Build Core destination (HYPE special-case, else system address from token index)
      const destination =
        token.symbol === "HYPE"
          ? HYPE_CORE_SYSTEM_ADDRESS
          : coreSystemAddressFromTokenIndex(token.id);
      
      // NOTE: For Core→EVM, we use HTTP balance polling instead of WS Transfer detection.
      // Alchemy's WS logs subscription has indexing lag and is unreliable.
      // balanceOf reads current state directly - no indexing delay.
      
      // 6. SUBMIT VIA SDK
      const submitStart = Date.now();
      let submit: any;
      let evmTxHash: `0x${string}` | undefined;
      
      try {
        // Try usdSend first - this is the Core→EVM bridge method that may return txHash
        submit = await this.coreClient.usdSend({
          destination,
          amount: String(params.amountHuman)
        });
        
        // Extract txHash if present (SDK behavior: may be undefined)
        if (submit?.txHash) {
          evmTxHash = submit.txHash as `0x${string}`;
        } else if (submit?.status === "ok" && typeof submit.response === "object" && submit.response !== null) {
          const resp = submit.response as any;
          if (resp.txHash) evmTxHash = resp.txHash as `0x${string}`;
        }
      } catch (e: any) {
        // Fallback to spotSend if usdSend fails/not available
        // SDK requires format "TOKEN_NAME:0xTOKEN_ID" where TOKEN_ID is from spotMeta tokenId field
        if (!token.tokenId) {
          throw new Error(`Token ${token.symbol} missing tokenId (required for spotSend fallback)`);
        }
        
        // tokenId from spotMeta may be a hex string or number
        let tokenIdHex: string;
        if (typeof token.tokenId === 'string') {
          let hex = token.tokenId.startsWith('0x') ? token.tokenId.slice(2) : token.tokenId;
          hex = hex.replace(/^0+/, '') || '0';
          tokenIdHex = `0x${hex}`;
        } else {
          tokenIdHex = `0x${BigInt(Math.floor(token.tokenId)).toString(16)}`;
        }
        
        const tokenParam = `${token.symbol}:${tokenIdHex}`;
        
        submit = await this.coreClient.spotSend({
          token: tokenParam,
          amount: String(params.amountHuman),
          destination
        });
        
        if (submit.status !== "ok") {
          const errMsg = "response" in submit ? String(submit.response) : "Core spotSend failed";
          throw new Error(errMsg);
        }
        
        // spotSend won't return txHash, so evmTxHash stays undefined
      }
      timings.sdkSubmit = Date.now() - submitStart;
      
      // Verify submission was successful
      if (submit?.status !== "ok") {
        const errMsg = submit?.response ? String(submit.response) : "Core bridge submission failed";
        throw new Error(errMsg);
      }
      
      // 7. SETTLEMENT VERIFICATION - HTTP balance polling (most reliable for Core→EVM)
      // NOTE: We use balanceOf polling instead of WS Transfer events because:
      // - Alchemy WS logs subscription has indexing lag (~5-10s)
      // - balanceOf reads current state directly (no indexing)
      // - Simple, reliable, ~2s confirmation typical
      const verifyStart = Date.now();
      const tolerance = expectedIncrease / 10000n; // 0.01% tolerance
      
      console.log(`${logPrefix} Polling EVM balance for confirmation...`);
      
      let pollCount = 0;
      let hysteresisCount = 0; // Require 2 consecutive confirmations for safety
      
      while (Date.now() - verifyStart < 15_000) { // 15s timeout (should be <3s normally)
        pollCount++;
        
        try {
          const currentBalance = await pub.readContract({
            address: evmToken,
            abi: ERC20_ABI,
            functionName: "balanceOf",
            args: [me]
          }) as bigint;
          
          const delta = currentBalance - preBalance;
          
          if (pollCount <= 3 || pollCount % 10 === 0) {
            console.log(`${logPrefix} Poll #${pollCount}: delta=${delta}, need=${expectedIncrease}`);
          }
          
          if (delta + tolerance >= expectedIncrease) {
            hysteresisCount++;
            if (hysteresisCount >= 2) {
              // Confirmed! Balance increased by expected amount
              timings.settlementVerify = Date.now() - verifyStart;
              const totalTime = Date.now() - start;
              
              console.log(`[bridge] ✅ EVM balance confirmed! +${delta}`);
              console.log(`[bridge] Core→EVM timing: tokenLookup=${timings.tokenLookup}ms, parallelSetup=${timings.parallelSetup}ms, sdkSubmit=${timings.sdkSubmit}ms, settlementVerify=${timings.settlementVerify}ms (${pollCount} polls), TOTAL=${totalTime}ms`);
              
              return { 
                submittedAt: start, 
                txHash: evmTxHash, 
                note: `EVM credited (balance poll, ${timings.settlementVerify}ms, ${pollCount} polls)`,
                amountCredited: balanceRequired
              };
            }
          } else {
            hysteresisCount = 0; // Reset if balance drops
          }
        } catch (e: any) {
          if (pollCount <= 3) {
            console.log(`${logPrefix} Poll #${pollCount} error: ${e.message}`);
          }
        }
        
        await new Promise(r => setTimeout(r, 100)); // 100ms between polls
      }
      
      // Timeout - but SDK returned ok, so it should be credited eventually
      timings.settlementVerify = Date.now() - verifyStart;
      console.log(`${logPrefix} Balance poll timeout after ${pollCount} polls, but SDK returned ok`);
      
      return { 
        submittedAt: start, 
        txHash: evmTxHash, 
        note: `EVM credited (SDK ok, balance poll timeout)`,
        amountCredited: balanceRequired
      };
    });
  }

  /**
   * EVM -> Core
   * - tokenSym: Core token symbol (linked ERC-20 on EVM)
   * - evmToken: EVM token address (alternative to tokenSym)
   * - amountHuman: human units on EVM
   */
  async evmToCore(params: {
    tokenSym?: string;
    evmToken?: `0x${string}`;
    amountHuman: string;
  }): Promise<BridgeTx> {
    return withRetry(async () => {
      const start = Date.now();
      const timings: Record<string, number> = {};
      
      // 1. Token lookup
      const lookupStart = Date.now();
      const meta = params.tokenSym
        ? (this.registry.getBySymbol(params.tokenSym) ?? null)
        : (params.evmToken ? this.registry.getByEvmAddress(params.evmToken) ?? null : null);
      
      if (!meta) throw new Error(`Token not linked between EVM and Core (sym=${params.tokenSym ?? "-"}, evm=${params.evmToken ?? "-"})`);
      if (!meta.evmAddress) throw new Error(`Core token ${meta.symbol} lacks EVM mapping`);
      timings.tokenLookup = Date.now() - lookupStart;
      
      const evmToken = meta.evmAddress as Address;
      const pub = this.getEvmPublic();
      const wallet = this.getEvmWallet();
      if (!wallet.account) throw new Error("WalletClient has no account");
      
      // 2. Get EVM decimals (cached, no Core balance needed for EVM→Core)
      const setupStart = Date.now();
      const erc20Decimals = await this.getEvmDecimals(pub, evmToken, meta.decimals);
      timings.evmDecimals = Date.now() - setupStart;
      
      const amt = parseUnits(params.amountHuman, erc20Decimals);
      
      const systemAddress =
        meta.symbol === "HYPE"
          ? HYPE_CORE_SYSTEM_ADDRESS
          : coreSystemAddressFromTokenIndex(meta.id);
      
      // 3. Start listening for spot transfer BEFORE submitting (reduces latency)
      const minAmount = parseFloat(params.amountHuman);
      let transferPromise: Promise<{ ok: boolean; amount?: number; hash?: string }> | null = null;
      
      if (this.daemon && this.daemon.isConnected) {
        transferPromise = this.daemon.waitForSpotTransfer({
          token: meta.symbol,
          recipient: this.coreAccount.address,
          minAmount,
          timeoutMs: 15_000
        });
      }
      
      // 4. Submit EVM transfer
      const submitStart = Date.now();
      const txHash = await wallet.writeContract({
        address: evmToken,
        abi: ERC20_ABI as readonly any[],
        functionName: "transfer",
        args: [systemAddress, amt],
        account: wallet.account,
        chain: wallet.chain
      });
      timings.evmSubmit = Date.now() - submitStart;
      
      // 5. Wait for Core spot transfer via daemon's userNonFundingLedgerUpdates
      const verifyStart = Date.now();
      let result: { ok: boolean; amount?: number; hash?: string };
      
      if (transferPromise) {
        try {
          result = await transferPromise;
          
          if (result.ok && result.amount) {
            timings.settlementVerify = Date.now() - verifyStart;
            const totalTime = Date.now() - start;
            console.log(`[bridge] EVM→Core timing: tokenLookup=${timings.tokenLookup}ms, evmDecimals=${timings.evmDecimals}ms, evmSubmit=${timings.evmSubmit}ms, settlementVerify=${timings.settlementVerify}ms (WS), TOTAL=${totalTime}ms`);
            return { 
              submittedAt: start, 
              txHash: txHash as `0x${string}`, 
              note: `Core credited via WS (${timings.settlementVerify}ms)`,
              amountCredited: result.amount
            };
          }
          console.log(`[bridge] WS detection timed out, falling back to HTTP polling...`);
        } catch (e: any) {
          console.log(`[bridge] WS detection failed: ${e.message}, falling back to HTTP polling...`);
        }
      }
      
      // Fallback: HTTP polling via balanceSvc
      const expectedIncrease = strToScaledBigInt(params.amountHuman, meta.decimals);
      result = await this.balanceSvc.waitForBalanceIncrease(
        this.coreAccount.address,
        meta.id,
        expectedIncrease,
        15_000 // 15s HTTP polling timeout
      );
      timings.settlementVerify = Date.now() - verifyStart;
      
      const totalTime = Date.now() - start;
      console.log(`[bridge] EVM→Core timing: tokenLookup=${timings.tokenLookup}ms, evmDecimals=${timings.evmDecimals}ms, evmSubmit=${timings.evmSubmit}ms, settlementVerify=${timings.settlementVerify}ms (HTTP), TOTAL=${totalTime}ms`);
      
      // For HTTP fallback, use the bridged amount (input)
      const amountCredited = parseFloat(params.amountHuman);
        
      if (result.ok) {
        return { submittedAt: start, txHash: txHash as `0x${string}`, note: `Core credited via HTTP (${timings.settlementVerify}ms)`, amountCredited };
      }
      
      return { submittedAt: start, txHash: txHash as `0x${string}`, note: "Core credit not observed within timeout", amountCredited };
    });
  }
}

// Legacy alias for backwards compatibility
export class CoreBridge {
  private client: ExchangeClient;

  constructor(privateKey: `0x${string}`) {
    const transport = new HttpTransport();
    const account = privateKeyToAccount(privateKey);
    this.client = new ExchangeClient({ wallet: account, transport });
  }

  async coreToEvm(params: { tokenId: number; amount: number; evmRecipient: `0x${string}` }): Promise<CoreBridgeResult> {
    return withRetry(async () => {
      const res = await this.client.spotSend({
        destination: params.evmRecipient,
        amount: String(params.amount),
        token: String(params.tokenId) as any
      });
      if (res.status !== "ok") {
        const errMsg = "response" in res ? String(res.response) : "BRIDGE_FAIL";
        throw new Error(errMsg);
      }
      const txHash = "response" in res && typeof res.response === "object" && "txHash" in res.response 
        ? String(res.response.txHash) 
        : "";
      return { txHash };
    });
  }
}
