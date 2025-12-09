import { request } from "undici";

type InfoBody = Record<string, unknown> & { type: string };

export class CoreHttp {
  constructor(private infoUrl: string, private exchangeUrl: string) {}

  async info<T>(body: InfoBody): Promise<T> {
    const res = await request(this.infoUrl, {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" }
    });
    if (res.statusCode >= 400) throw new Error(`INFO_${res.statusCode}`);
    return res.body.json() as Promise<T>;
  }

  async exchange<T>(body: any, signature: string): Promise<T> {
    const res = await request(this.exchangeUrl, {
      method: "POST",
      body: JSON.stringify({ ...body, signature }),
      headers: { "content-type": "application/json" }
    });
    if (res.statusCode >= 400) throw new Error(`EXCHANGE_${res.statusCode}`);
    return res.body.json() as Promise<T>;
  }
}
