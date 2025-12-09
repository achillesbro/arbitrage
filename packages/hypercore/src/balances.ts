import { CoreHttp } from "./http.js";
import type { CoreBalance } from "./types.js";
import { TokenRegistry } from "./registry.js";
import { strToScaledBigInt } from "./utils.js";

export class BalanceSvc {
  constructor(private http: CoreHttp, private registry: TokenRegistry) {}

  async fetchAll(user: string): Promise<CoreBalance[]> {
    // API: POST /info with { type: "spotClearinghouseState", user: "0x..." }
    // Response: { balances: [{ coin, token, total, hold, entryNtl }, ...] }
    const data = await this.http.info<any>({ type: "spotClearinghouseState", user });
    const balances: any[] = data?.balances ?? [];
    
    return balances.map(b => {
      const tokenIndex = Number(b.token); // Token index in tokens array
      const meta = this.registry.getById(tokenIndex);
      const decimals = meta?.decimals ?? 6;
      
      // Values are strings with decimal representation (e.g., "15.11716524")
      // Convert to BigInt using the token's decimals
      const total = strToScaledBigInt(b.total ?? "0", decimals);
      const hold = strToScaledBigInt(b.hold ?? "0", decimals);
      const free = total - hold;
      
      return {
        tokenId: tokenIndex,
        free,
        hold,
        total,
        symbol: meta?.symbol ?? b.coin ?? String(tokenIndex),
        decimals
      };
    });
  }
}
