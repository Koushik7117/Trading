import { describe, expect, it, vi } from "vitest";
import { loadBotConfig } from "@t212/core";
import { AlpacaMarketData } from "./alpaca-market-data.js";
import { createStopReplacementService } from "./stop-replacement-setup.js";

const now = Date.parse("2026-12-28T15:00:00Z");
const quote = {
  bp: 104.2,
  bs: 100,
  bx: "V",
  ap: 104.3,
  as: 100,
  ax: "V",
  c: ["R"],
  t: "2026-12-28T14:59:55.123456789Z",
};
const trade = {
  p: 104.25,
  s: 10,
  x: "V",
  c: ["@"],
  t: "2026-12-28T14:59:56Z",
};

function requestWith(
  quoteValue: unknown = quote,
  tradeValue: unknown = trade,
): ReturnType<typeof vi.fn<typeof fetch>> {
  return vi.fn<typeof fetch>(async (url) => {
    const body = String(url).includes("/quotes/")
      ? { symbol: "AMD", quote: quoteValue }
      : { symbol: "AMD", trade: tradeValue };
    return new Response(JSON.stringify(body));
  });
}

async function rejectionMessage(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof Error) {
      return error.message;
    }
    throw error;
  }
  throw new Error("Expected promise to reject.");
}

describe("Alpaca market data", () => {
  it("requests IEX quotes and trades using paper credentials in headers", async () => {
    const request = requestWith();
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      request,
      () => now,
    );
    const snapshot = await source.latest("amd");

    expect(snapshot).toMatchObject({
      symbol: "AMD",
      bid: 104.2,
      ask: 104.3,
      tradePrice: 104.25,
      quoteTime: quote.t,
      tradeTime: trade.t,
    });
    expect(request).toHaveBeenCalledTimes(2);
    for (const [url, options] of request.mock.calls) {
      expect(url).toMatch(
        /^https:\/\/data\.alpaca\.markets\/v2\/stocks\/AMD\//,
      );
      expect(url).toContain("?feed=iex");
      expect(url).not.toContain("secret");
      expect(options?.headers).toEqual({
        "APCA-API-KEY-ID": "key",
        "APCA-API-SECRET-KEY": "secret",
      });
      expect(options?.redirect).toBe("error");
    }
  });

  it.each([
    ["stale quote", { ...quote, t: "2026-12-28T14:58:59Z" }, trade],
    ["stale trade", quote, { ...trade, t: "2026-12-28T14:58:59Z" }],
    ["future quote", { ...quote, t: "2026-12-28T15:00:06Z" }, trade],
    ["zero bid", { ...quote, bp: 0 }, trade],
    ["crossed quote", { ...quote, bp: 105 }, trade],
  ])("rejects %s", async (_label, quoteValue, tradeValue) => {
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      requestWith(quoteValue, tradeValue),
      () => now,
    );
    await expect(source.latest("AMD")).rejects.toThrow();
  });

  it("rejects invalid symbols and does not send credentials", async () => {
    const request = requestWith();
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      request,
      () => now,
    );
    await expect(source.latest("../AMD")).rejects.toThrow("Invalid Alpaca");
    expect(request).not.toHaveBeenCalled();
  });

  it("accepts data exactly 60 seconds old", async () => {
    const request = requestWith(
      { ...quote, t: "2026-12-28T14:59:00Z" },
      { ...trade, t: "2026-12-28T14:59:00Z" },
    );
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      request,
      () => now,
    );
    await expect(source.latest("AMD")).resolves.toMatchObject({
      symbol: "AMD",
    });
  });

  it("includes quote details when quote data is stale", async () => {
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      requestWith({ ...quote, t: "2026-12-28T14:58:59Z" }),
      () => now,
    );
    const message = await rejectionMessage(source.latestQuote("AMD"));

    expect(message).toContain('"bidPrice":104.2');
    expect(message).toContain('"bidSize":100');
    expect(message).toContain('"bidExchange":"V"');
    expect(message).toContain('"askPrice":104.3');
    expect(message).toContain('"askSize":100');
    expect(message).toContain('"askExchange":"V"');
    expect(message).toContain('"conditions":["R"]');
    expect(message).toContain('"time":"2026-12-28T14:58:59Z"');
    expect(message).toContain('"ageMs":61000');
    expect(message).toContain('"checkedAtUtc":"2026-12-28T15:00:00.000Z"');
  });

  it("includes trade details when trade data is stale", async () => {
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      requestWith(quote, { ...trade, t: "2026-12-28T14:58:59Z" }),
      () => now,
    );
    const message = await rejectionMessage(source.latestTrade("AMD"));

    expect(message).toContain('"price":104.25');
    expect(message).toContain('"size":10');
    expect(message).toContain('"exchange":"V"');
    expect(message).toContain('"conditions":["@"]');
    expect(message).toContain('"time":"2026-12-28T14:58:59Z"');
    expect(message).toContain('"ageMs":61000');
    expect(message).toContain('"checkedAtUtc":"2026-12-28T15:00:00.000Z"');
  });

  it("can request a quote without requiring a fresh trade", async () => {
    const request = requestWith(quote, {
      ...trade,
      t: "2026-12-28T14:58:59Z",
    });
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      request,
      () => now,
    );
    await expect(source.latestQuote("AMD")).resolves.toMatchObject({
      bid: 104.2,
      quoteTime: quote.t,
    });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[0]).toContain("/quotes/");
    await expect(source.latest("AMD")).rejects.toThrow("stale");
  });

  it("checks freshness again when combining quote and trade", async () => {
    const times = [now, now, now + 70_000];
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      requestWith(),
      () => times.shift() ?? now + 30_000,
    );
    const message = await rejectionMessage(source.latest("AMD"));

    expect(message).toContain('"quoteFresh":false');
    expect(message).toContain('"tradeFresh":false');
    expect(message).toContain('"bidPrice":104.2');
    expect(message).toContain('"price":104.25');
    expect(message).toContain('"time":"2026-12-28T14:59:55.123456789Z"');
    expect(message).toContain('"time":"2026-12-28T14:59:56Z"');
  });

  it("reports HTTP errors without returning response bodies or credentials", async () => {
    const request = vi.fn<typeof fetch>(
      async () => new Response("secret", { status: 403 }),
    );
    const source = new AlpacaMarketData(
      "key",
      "secret",
      60,
      request,
      () => now,
    );
    await expect(source.latest("AMD")).rejects.toThrow("HTTP 403");
    await expect(source.latest("AMD")).rejects.not.toThrow("secret");
  });

  it.each([20, 120, 150])(
    "applies a %i-second freshness limit to both quotes and trades",
    async (maxAge) => {
      const timestamp = new Date(now - maxAge * 1_000).toISOString();
      const staleTimestamp = new Date(now - maxAge * 1_000 - 1).toISOString();
      const source = new AlpacaMarketData(
        "key",
        "secret",
        maxAge,
        requestWith({ ...quote, t: timestamp }, { ...trade, t: timestamp }),
        () => now,
      );
      await expect(source.latest("AMD")).resolves.toMatchObject({
        quoteTime: timestamp,
        tradeTime: timestamp,
      });

      const staleQuote = new AlpacaMarketData(
        "key",
        "secret",
        maxAge,
        requestWith(
          { ...quote, t: staleTimestamp },
          { ...trade, t: timestamp },
        ),
        () => now,
      );
      await expect(staleQuote.latestQuote("AMD")).rejects.toThrow("stale");
      await expect(staleQuote.latest("AMD")).rejects.toThrow("stale");

      const staleTrade = new AlpacaMarketData(
        "key",
        "secret",
        maxAge,
        requestWith(
          { ...quote, t: timestamp },
          { ...trade, t: staleTimestamp },
        ),
        () => now,
      );
      await expect(staleTrade.latestTrade("AMD")).rejects.toThrow("stale");
      await expect(staleTrade.latest("AMD")).rejects.toThrow("stale");
    },
  );

  it("passes the configured freshness limit to the stop replacement service", async () => {
    const timestamp = new Date(Date.now() - 30_000).toISOString();
    vi.stubEnv("ALPACA_API_KEY_ID", "key");
    vi.stubEnv("ALPACA_API_SECRET_KEY", "secret");
    vi.stubGlobal(
      "fetch",
      requestWith({ ...quote, t: timestamp }, { ...trade, t: timestamp }),
    );
    try {
      const config = loadBotConfig();
      const rpc = { getStopReplacements: vi.fn(async () => []) };
      for (const maxAge of [20, 150]) {
        const service = await createStopReplacementService(
          rpc as never,
          {} as never,
          {} as never,
          {} as never,
          {
            ...config,
            dynamicStop: {
              ...config.dynamicStop,
              marketDataMaxAgeSeconds: maxAge,
            },
          },
          "demo",
        );
        if (service === undefined) {
          throw new Error("Stop replacement service was not created.");
        }
        if (maxAge === 20) {
          await expect(service.market.latest("AMD")).rejects.toThrow("stale");
        } else {
          await expect(service.market.latest("AMD")).resolves.toMatchObject({
            symbol: "AMD",
          });
        }
      }
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  });
});
