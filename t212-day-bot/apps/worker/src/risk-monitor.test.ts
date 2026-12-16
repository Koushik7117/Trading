import type { T212Order, T212Position } from "@t212/t212";
import { describe, expect, it } from "vitest";
import {
  assessDailyRisk,
  calculateCommittedRiskGbp,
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

describe("daily committed risk", () => {
  it("counts stop risk for covered shares and full notional for uncovered shares", () => {
    expect(
      calculateCommittedRiskGbp([position], [protectiveStop], 1.25),
    ).toBe(512);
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
      calculateCommittedRiskGbp(
        [{ ...position, quantity: -1 }],
        [],
        1.25,
      ),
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
});
