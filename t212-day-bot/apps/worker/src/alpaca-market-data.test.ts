import { describe, expect, it, vi } from "vitest";
import { AlpacaMarketData } from "./alpaca-market-data.js";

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

describe("Alpaca market data", () => {
  it("requests IEX quotes and trades using paper credentials in headers", async () => {
    const request = requestWith();
    const source = new AlpacaMarketData("key", "secret", request, () => now);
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
      requestWith(quoteValue, tradeValue),
      () => now,
    );
    await expect(source.latest("AMD")).rejects.toThrow();
  });

  it("rejects invalid symbols and does not send credentials", async () => {
    const request = requestWith();
    const source = new AlpacaMarketData("key", "secret", request, () => now);
    await expect(source.latest("../AMD")).rejects.toThrow("Invalid Alpaca");
    expect(request).not.toHaveBeenCalled();
  });

  it("accepts data exactly 60 seconds old", async () => {
    const request = requestWith(
      { ...quote, t: "2026-12-28T14:59:00Z" },
      { ...trade, t: "2026-12-28T14:59:00Z" },
    );
    const source = new AlpacaMarketData("key", "secret", request, () => now);
    await expect(source.latest("AMD")).resolves.toMatchObject({
      symbol: "AMD",
    });
  });

  it("can request a quote without requiring a fresh trade", async () => {
    const request = requestWith(quote, {
      ...trade,
      t: "2026-12-28T14:58:59Z",
    });
    const source = new AlpacaMarketData("key", "secret", request, () => now);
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
      requestWith(),
      () => times.shift() ?? now + 30_000,
    );
    await expect(source.latest("AMD")).rejects.toThrow("stale");
  });

  it("reports HTTP errors without returning response bodies or credentials", async () => {
    const request = vi.fn<typeof fetch>(
      async () => new Response("secret", { status: 403 }),
    );
    const source = new AlpacaMarketData("key", "secret", request, () => now);
    await expect(source.latest("AMD")).rejects.toThrow("HTTP 403");
    await expect(source.latest("AMD")).rejects.not.toThrow("secret");
  });
});
