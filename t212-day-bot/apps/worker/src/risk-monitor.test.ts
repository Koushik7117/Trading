import type { T212Order, T212Position } from "@t212/t212";
import type { BotConfig } from "@t212/core";
import { describe, expect, it, vi } from "vitest";
import {
  assessDailyRisk,
  calculateCommittedRiskGbp,
  RiskMonitor,
  withStopCoverage,
} from "./risk-monitor.js";

const position: T212Position = {
  averagePricePaid: 100,
  createdAt: "2026-12-16T15:00:00.000Z",
  currentPrice: 100,
  instrument: { currency: "USD", ticker: "AAPL_US_EQ" },
  quantity: 10,
  quantityAvailableForTrading: 6,
  quantityInPies: 0,
  walletImpact: {
    currency: "USD",
    currentValue: 1_000,
    fxImpact: 0,
    totalCost: 1_000,
    unrealizedProfitLoss: 0,
  },
};

const protectiveStop: T212Order = {
  createdAt: "2026-12-16T15:01:00.000Z",
  currency: "USD",
  filledQuantity: 0,
  filledValue: 0,
  id: 20,
  limitPrice: null,
  quantity: -4,
  side: "SELL",
  status: "NEW",
  stopPrice: 90,
  ticker: "AAPL_US_EQ",
  type: "STOP",
  value: null,
};

const testConfig: BotConfig = {
  scan: {
    intervalMinutes: 15,
    tradingWindow: {
      start: "09:45",
      end: "15:30",
      timeZone: "America/New_York",
    },
    setups: ["breakout_20d"],
  },
  watchlist: { source: "supabase" },
  marketMovers: { enabled: false },
  dynamicStop: { enabled: false, stepPercent: 2, marketDataMaxAgeSeconds: 120 },
  card: { expiryMinutes: 5, maxPriceDriftPct: 0.3 },
  risk: {
    dailyLossLimitGbp: 50,
    softLimitPct: 70,
    maxLossPerTradeGbp: 15,
    maxTradesPerDay: 3,
    maxPositionGbp: 500,
    maxSharesPerTrade: 2,
    minRewardRisk: 1,
  },
  order: {
    entryType: "limit",
    flatByNy: "15:55",
    executionTimeoutSeconds: 120,
  },
  notify: { channels: ["email"] },
  killSwitch: { default: false },
  purge: {
    auditLog: { enabled: false, retentionDays: 1 },
    approvals: { enabled: false, retentionDays: 1 },
    executionIntents: { enabled: false, retentionDays: 1 },
    expiredTradeCards: { enabled: false, retentionDays: 1 },
  },
};

describe("daily committed risk", () => {
  it("counts stop risk for covered shares and full notional for uncovered shares", () => {
    expect(calculateCommittedRiskGbp([position], [protectiveStop], 1.25)).toBe(
      512,
    );
  });

  it("counts a stop that is mid-replacement only while the broker has none", () => {
    const coverage = [{ ticker: "AAPL", quantity: 10, stop_price: 90 }];
    expect(
      calculateCommittedRiskGbp(
        [position],
        withStopCoverage([], coverage),
        1.25,
      ),
    ).toBe(80);
    expect(withStopCoverage([protectiveStop], coverage)).toEqual([
      protectiveStop,
    ]);
  });

  it("applies soft and hard limits to P&L after committed stop risk", () => {
    expect(assessDailyRisk(-20, 15, 50, 70)).toMatchObject({
      pnlAfterCommittedRiskGbp: -35,
      softLimitGbp: 35,
      softLimitReached: true,
      hardLimitReached: false,
    });
    expect(assessDailyRisk(-20, 30, 50, 70).hardLimitReached).toBe(true);
  });

  it("fails closed for short positions and unsupported currency", () => {
    expect(() =>
      calculateCommittedRiskGbp([{ ...position, quantity: -1 }], [], 1.25),
    ).toThrow(/Short position/);

    expect(() =>
      calculateCommittedRiskGbp(
        [
          {
            ...position,
            instrument: { currency: "EUR", ticker: "AAPL_US_EQ" },
          },
        ],
        [],
        1.25,
      ),
    ).toThrow(/Cannot convert risk value/);
  });

  it("counts non-US holdings using their wallet currency and value", () => {
    const nonUsPosition: T212Position = {
      ...position,
      currentPrice: 10_000,
      instrument: { currency: "GBX", ticker: "VUSA_GB_EQ" },
      quantity: 1,
      walletImpact: {
        ...position.walletImpact,
        currency: "GBP",
        currentValue: 100,
      },
    };

    expect(calculateCommittedRiskGbp([nonUsPosition], [], 1.25)).toBe(100);
  });
});

describe("daily risk monitor failures", () => {
  it("retries a failed halt even after the original error has cleared", async () => {
    const haltDay = vi
      .fn()
      .mockRejectedValueOnce(new Error("network down"))
      .mockResolvedValue(true);
    const monitor = new RiskMonitor(
      {
        getSafetyChecks: vi
          .fn()
          .mockRejectedValueOnce(new Error("broker unreachable"))
          .mockRejectedValue(new Error("something else")),
        haltDay,
        logEvent: async () => "audit-id",
      } as never,
      {} as never,
      {} as never,
      { notifyAlert: async () => undefined } as never,
      testConfig,
      "demo",
    );
    const now = new Date("2026-12-16T18:00:00.000Z");

    await expect(monitor.tick(now)).rejects.toThrow("broker unreachable");
    await expect(monitor.tick(now)).rejects.toThrow("something else");

    expect(haltDay).toHaveBeenCalledWith(
      "2026-12-16",
      "demo",
      "broker unreachable",
    );
    expect(
      haltDay.mock.calls.filter(
        ([, , reason]) => reason === "broker unreachable",
      ),
    ).toHaveLength(2);
  });
});

describe("dashboard position snapshots", () => {
  it("persists current broker positions for the authenticated dashboard", async () => {
    const now = new Date("2026-12-16T18:00:00.000Z");
    const snapshotPosition = {
      ...position,
      quantity: 1,
      quantityAvailableForTrading: 1,
    };
    const nonUsPosition: T212Position = {
      ...snapshotPosition,
      instrument: { currency: "GBX", ticker: "VUSA_GB_EQ" },
      quantity: 0.1,
      quantityAvailableForTrading: 0.1,
      walletImpact: {
        ...snapshotPosition.walletImpact,
        currency: "GBP",
        currentValue: 10,
      },
    };
    const snapshotStop = { ...protectiveStop, quantity: -1 };
    const syncDashboardPositions = vi.fn(async () => true);
    const state = {
      trade_date: "2026-12-16",
      environment: "demo",
      starting_equity_gbp: 1_000,
      realised_pnl_gbp: 0,
      unrealised_pnl_gbp: 0,
      daily_pnl_gbp: 0,
      committed_risk_gbp: 0,
      halted: false,
      updated_at: now.toISOString(),
    };
    const rpc = {
      getDayState: async () => [state],
      getExecutionCards: async () => [],
      getExecutionIntents: async () => [],
      getOrders: async () => [],
      getSafetyChecks: async () => true,
      haltDay: async () => true,
      initializeDayState: async () => [state],
      logEvent: async () => "audit-id",
      syncDashboardPositions,
      updateDailyRisk: async () => [state],
    };
    const broker = {
      cancelOrder: async () => undefined,
      getAccountSummary: async () => ({
        cash: {
          availableToTrade: 1_000,
          inPies: 0,
          reservedForOrders: 0,
        },
        currency: "GBP",
        id: 1,
        investments: {
          currentValue: 1_000,
          realizedProfitLoss: 0,
          totalCost: 1_000,
          unrealizedProfitLoss: 0,
        },
        totalValue: 1_000,
      }),
      getPendingOrders: async () => [snapshotStop],
      getPositions: async () => [snapshotPosition, nonUsPosition],
    };
    const pack = {
      marketClock: async (nowNewYork: string) => ({
        now_new_york: nowNewYork,
        date: nowNewYork.slice(0, 10),
        calendar_known: true,
        open: true,
        reason: "market open",
        closes: "16:00",
      }),
      quote: async (symbols: readonly string[]) => ({
        quotes: Object.fromEntries(
          symbols.map((symbol) => [
            symbol,
            {
              symbol,
              price: symbol === "GBPUSD=X" ? 1.25 : 100,
              time: now.toISOString(),
              source: "test",
            },
          ]),
        ),
        errors: [],
      }),
    };
    const cards = {
      createExitCard: async () => null,
      notifyAlert: async () => undefined,
    };
    const monitor = new RiskMonitor(
      rpc,
      broker,
      pack,
      cards,
      testConfig,
      "demo",
    );

    await monitor.tick(now);

    expect(syncDashboardPositions).toHaveBeenCalledWith(
      "demo",
      expect.arrayContaining([
        expect.objectContaining({
          ticker: "AAPL",
          instrument_ticker: "AAPL_US_EQ",
          quantity: 1,
          quantity_available: 1,
          current_price: 100,
          average_price: 100,
          currency: "USD",
          gbp_usd: 1.25,
        }),
        expect.objectContaining({
          ticker: "VUSA_GB_EQ",
          instrument_ticker: "VUSA_GB_EQ",
          quantity: 0.1,
          currency: "GBX",
        }),
      ]),
    );
  });
});
