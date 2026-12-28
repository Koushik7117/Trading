import { z } from "zod";

const symbolSchema = z.string().regex(/^[A-Z][A-Z0-9.]{0,9}$/);
const quoteSchema = z.object({
  bp: z.number().finite().positive(),
  bs: z.number().int().positive(),
  ap: z.number().finite().positive(),
  as: z.number().int().positive(),
  bx: z.string().min(1),
  ax: z.string().min(1),
  c: z.array(z.string()),
  t: z.string().datetime({ offset: true }),
});
const tradeSchema = z.object({
  p: z.number().finite().positive(),
  s: z.number().int().positive(),
  x: z.string().min(1),
  c: z.array(z.string()),
  t: z.string().datetime({ offset: true }),
});

export interface AlpacaQuote {
  symbol: string;
  bid: number;
  bidSize: number;
  bidExchange: string;
  ask: number;
  askSize: number;
  askExchange: string;
  quoteConditions: string[];
  quoteTime: string;
}

export interface AlpacaTrade {
  symbol: string;
  tradePrice: number;
  tradeSize: number;
  tradeExchange: string;
  tradeConditions: string[];
  tradeTime: string;
}

export type AlpacaMarketSnapshot = AlpacaQuote & AlpacaTrade;

export class AlpacaMarketData {
  constructor(
    private readonly apiKey: string,
    private readonly apiSecret: string,
    private readonly request: typeof fetch = fetch,
    private readonly clock: () => number = Date.now,
  ) {
    if (!apiKey.trim() || !apiSecret.trim()) {
      throw new Error("Alpaca market data requires an API key and secret.");
    }
  }

  async latest(symbol: string): Promise<AlpacaMarketSnapshot> {
    const [quote, trade] = await Promise.all([
      this.latestQuote(symbol),
      this.latestTrade(symbol),
    ]);
    const now = this.clock();
    if (!isFresh(quote.quoteTime, now) || !isFresh(trade.tradeTime, now)) {
      throw new Error(
        `Alpaca market data for ${quote.symbol} is stale or future-dated.`,
      );
    }
    return { ...quote, ...trade };
  }

  async latestQuote(symbol: string): Promise<AlpacaQuote> {
    const ticker = parseSymbol(symbol);
    const result = z
      .object({ symbol: z.literal(ticker), quote: quoteSchema })
      .safeParse(
        await this.#get(`/v2/stocks/${ticker}/quotes/latest?feed=iex`),
      );
    if (!result.success) {
      throw new Error(`Alpaca returned an invalid quote for ${ticker}.`);
    }
    const quote = result.data.quote;
    if (!isFresh(quote.t, this.clock())) {
      throw new Error(`Alpaca quote for ${ticker} is stale or future-dated.`);
    }
    if (quote.bp > quote.ap) {
      throw new Error(`Alpaca returned a crossed quote for ${ticker}.`);
    }
    return {
      symbol: ticker,
      bid: quote.bp,
      bidSize: quote.bs,
      bidExchange: quote.bx,
      ask: quote.ap,
      askSize: quote.as,
      askExchange: quote.ax,
      quoteConditions: quote.c,
      quoteTime: quote.t,
    };
  }

  async latestTrade(symbol: string): Promise<AlpacaTrade> {
    const ticker = parseSymbol(symbol);
    const result = z
      .object({ symbol: z.literal(ticker), trade: tradeSchema })
      .safeParse(
        await this.#get(`/v2/stocks/${ticker}/trades/latest?feed=iex`),
      );
    if (!result.success) {
      throw new Error(`Alpaca returned an invalid trade for ${ticker}.`);
    }
    const trade = result.data.trade;
    if (!isFresh(trade.t, this.clock())) {
      throw new Error(`Alpaca trade for ${ticker} is stale or future-dated.`);
    }
    return {
      symbol: ticker,
      tradePrice: trade.p,
      tradeSize: trade.s,
      tradeExchange: trade.x,
      tradeConditions: trade.c,
      tradeTime: trade.t,
    };
  }

  async #get(path: string): Promise<unknown> {
    let response: Response;
    try {
      response = await this.request(`https://data.alpaca.markets${path}`, {
        headers: {
          "APCA-API-KEY-ID": this.apiKey,
          "APCA-API-SECRET-KEY": this.apiSecret,
        },
        redirect: "error",
        signal: AbortSignal.timeout(10_000),
      });
    } catch {
      throw new Error("Alpaca market-data request failed or timed out.");
    }
    if (!response.ok) {
      throw new Error(
        `Alpaca market-data request failed (HTTP ${response.status}).`,
      );
    }
    try {
      return await response.json();
    } catch {
      throw new Error("Alpaca returned invalid JSON market data.");
    }
  }
}

function parseSymbol(symbol: string): string {
  const parsed = symbolSchema.safeParse(symbol.toUpperCase());
  if (!parsed.success) {
    throw new Error("Invalid Alpaca stock symbol.");
  }
  return parsed.data;
}

function isFresh(timestamp: string, now: number): boolean {
  const age = now - Date.parse(timestamp);
  // Tolerates a PC clock running slightly behind the exchange.
  return Number.isFinite(age) && age >= -5_000 && age <= 60_000;
}
