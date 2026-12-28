import { describe, expect, it, vi } from "vitest";
import { MarketMovers, isFreshMover } from "./market-movers.js";
import { PremarketMovers } from "./premarket-movers.js";
import type { EmailNotifier } from "./notifier.js";

const now = new Date("2026-10-19T13:15:00Z");
const freshMover = {
  ticker: "TSLA",
  price: 250,
  changePct: 8,
  volume: 100_000,
  updatedAt: now.getTime() - 10_000,
};

describe("Massive market movers", () => {
  it("authenticates with a header and converts snapshot timestamps", async () => {
    const request = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            status: "OK",
            tickers: [
              {
                ticker: "TSLA",
                todaysChangePerc: 8,
                updated: freshMover.updatedAt * 1_000_000,
                day: { c: 250, v: 100_000 },
              },
            ],
          }),
        ),
    );
    const source = new MarketMovers("test-key", request);
    const movers = await source.gainers();
    expect(movers).toEqual([freshMover]);
    expect(isFreshMover(movers[0]!, now.getTime())).toBe(true);
    expect(isFreshMover(movers[0]!, now.getTime() + 121_000)).toBe(false);
    expect(isFreshMover(movers[0]!, now.getTime() - 60_000)).toBe(false);
    expect(request.mock.calls[0]?.[0]).not.toContain("test-key");
    expect(request.mock.calls[0]?.[1]?.headers).toEqual({
      Authorization: "Bearer test-key",
    });
  });

  it("surfaces API errors without exposing credentials", async () => {
    const source = new MarketMovers(
      "test-key",
      async () => new Response("", { status: 403 }),
    );
    await expect(source.gainers()).rejects.toThrow(
      "API key lacks top-mover entitlement",
    );
    await expect(source.gainers()).rejects.not.toThrow("test-key");
  });
});

describe("pre-market movers", () => {
  it("reports only fresh supported movers and emails once before the open", async () => {
    const source = {
      gainers: vi.fn(async () => [
        freshMover,
        { ...freshMover, ticker: "STALE", updatedAt: now.getTime() - 900_000 },
        { ...freshMover, ticker: "OTHER" },
      ]),
    };
    const broker = {
      getInstruments: vi.fn(async () => [
        { ticker: "TSLA_US_EQ" },
        { ticker: "STALE_US_EQ" },
      ]),
    };
    const rpc = {
      logEvent: vi.fn(async () => "event-id"),
      getAuditLog: vi.fn(async () => []),
    };
    const pack = {
      marketClock: vi.fn(async () => ({
        now_new_york: "2026-10-19 09:15",
        date: "2026-10-19",
        calendar_known: true,
        open: false,
        reason: "before the open",
      })),
    };
    const email = {
      sendMoverReport: vi.fn<EmailNotifier["sendMoverReport"]>(async () => {}),
    };
    const service = new PremarketMovers(
      source,
      broker,
      rpc,
      pack,
      email,
      "demo",
    );

    await service.tick(now);
    await service.tick(now);
    expect(source.gainers).toHaveBeenCalledOnce();
    expect(rpc.logEvent).toHaveBeenCalledWith(
      "market_movers.premarket",
      "demo",
      null,
      expect.objectContaining({
        movers: [expect.objectContaining({ ticker: "TSLA" })],
        excluded_count: 2,
      }),
    );
    expect(email.sendMoverReport).toHaveBeenCalledOnce();
    expect(email.sendMoverReport.mock.calls[0]?.[1]).toContain("TSLA");
  });

  it("does not discover on a holiday or outside the pre-market window", async () => {
    const source = { gainers: vi.fn(async () => []) };
    const service = new PremarketMovers(
      source,
      { getInstruments: async () => [] },
      { logEvent: async () => "", getAuditLog: async () => [] },
      {
        marketClock: async () => ({
          now_new_york: "2026-12-25 09:15",
          date: "2026-12-25",
          calendar_known: true,
          open: false,
          reason: "NYSE holiday: Christmas",
        }),
      },
      { sendMoverReport: async () => {} },
      "demo",
    );
    await service.tick(new Date("2026-12-25T14:15:00Z"));
    await service.tick(new Date("2026-12-25T14:30:00Z"));
    expect(source.gainers).not.toHaveBeenCalled();
  });

  it("retries a failed summary and avoids another send after restart", async () => {
    const source = { gainers: vi.fn(async () => [freshMover]) };
    const broker = { getInstruments: async () => [{ ticker: "TSLA_US_EQ" }] };
    const rpc = {
      logEvent: vi.fn(async () => "event-id"),
      getAuditLog: vi.fn(async () => [
        {
          id: "event-id",
          occurred_at: now.toISOString(),
          environment: "demo",
          card_id: null,
          event_type: "market_movers.premarket_email_sent",
          details: {},
          actor_email: null,
        },
      ]),
    };
    const pack = {
      marketClock: async () => ({
        now_new_york: "2026-10-19 09:15",
        date: "2026-10-19",
        calendar_known: true,
        open: false,
        reason: "before the open",
      }),
    };
    const email = {
      sendMoverReport: vi
        .fn<EmailNotifier["sendMoverReport"]>()
        .mockRejectedValueOnce(new Error("SMTP unavailable"))
        .mockResolvedValue(undefined),
    };
    rpc.getAuditLog.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    const service = new PremarketMovers(
      source,
      broker,
      rpc,
      pack,
      email,
      "demo",
    );
    await expect(service.tick(now)).rejects.toThrow("SMTP unavailable");
    await service.tick(new Date(now.getTime() + 60_000));
    await service.tick(new Date(now.getTime() + 120_000));
    expect(email.sendMoverReport).toHaveBeenCalledTimes(2);
    expect(source.gainers).toHaveBeenCalledTimes(2);

    const restarted = new PremarketMovers(
      source,
      broker,
      rpc,
      pack,
      email,
      "demo",
    );
    await restarted.tick(new Date(now.getTime() + 180_000), true);
    expect(email.sendMoverReport).toHaveBeenCalledTimes(2);
  });
});
