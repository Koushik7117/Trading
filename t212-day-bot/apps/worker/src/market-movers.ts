import { z } from "zod";

const responseSchema = z.object({
  status: z.literal("OK"),
  tickers: z.array(
    z.object({
      ticker: z.string().min(1),
      todaysChangePerc: z.number().finite(),
      updated: z.number().finite().positive(),
      day: z.object({
        c: z.number().finite().positive(),
        v: z.number().finite().nonnegative(),
      }),
    }),
  ),
});

export interface MarketMover {
  ticker: string;
  price: number;
  changePct: number;
  volume: number;
  updatedAt: number;
}

export function isFreshMover(mover: MarketMover, now = Date.now()): boolean {
  return isFreshTimestamp(mover.updatedAt, now);
}

export function isFreshTimestamp(value: number, now = Date.now()): boolean {
  return (
    Number.isFinite(value) && value <= now + 30_000 && value >= now - 120_000
  );
}

export class MarketMovers {
  constructor(
    readonly apiKey: string,
    readonly request: typeof fetch = fetch,
  ) {
    if (!apiKey.trim()) {
      throw new Error("Set MASSIVE_API_KEY to enable market movers.");
    }
  }

  async gainers(): Promise<MarketMover[]> {
    let response: Response;
    try {
      response = await this.request(
        "https://api.massive.com/v2/snapshot/locale/us/markets/stocks/gainers",
        {
          headers: { Authorization: `Bearer ${this.apiKey}` },
          signal: AbortSignal.timeout(10_000),
        },
      );
    } catch {
      throw new Error("Massive market-movers request failed or timed out.");
    }
    if (!response.ok) {
      if (response.status === 403) {
        throw new Error(
          "Massive market-movers access is forbidden. The API key lacks top-mover entitlement; upgrade the Massive plan or disable marketMovers.",
        );
      }
      throw new Error(
        `Massive market-movers request failed (HTTP ${response.status}).`,
      );
    }
    const parsed = responseSchema.safeParse(await response.json());
    if (!parsed.success) {
      throw new Error("Massive returned an invalid market-movers response.");
    }
    return parsed.data.tickers.map((mover) => ({
      ticker: mover.ticker.toUpperCase(),
      price: mover.day.c,
      changePct: mover.todaysChangePerc,
      volume: mover.day.v,
      updatedAt: Math.floor(mover.updated / 1_000_000),
    }));
  }
}
