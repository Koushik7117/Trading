import type { T212HistoricalOrder, T212Position } from "@t212/t212";
import { describe, expect, it, vi } from "vitest";
import {
  estimateSellPnlGbp,
  realisedPnlGbp,
  SellPnlReconciler,
} from "./sell-pnl.js";

const position: T212Position = {
  averagePricePaid: 100,
  createdAt: "2026-12-16T15:00:00.000Z",
  currentPrice: 110,
  instrument: { currency: "USD", ticker: "AAPL_US_EQ" },
  quantity: 2,
  quantityAvailableForTrading: 2,
  quantityInPies: 0,
  walletImpact: {
    currency: "GBP",
    currentValue: 176,
    fxImpact: 0,
    totalCost: 150,
    unrealizedProfitLoss: 26,
  },
};

function fill(
  id: number,
  quantity: number,
  realisedProfitLoss: number | null,
  currency = "GBP",
): T212HistoricalOrder {
  return {
    order: {
      filledQuantity: -2,
      id: 7,
      quantity: -2,
      side: "SELL",
      status: "FILLED",
      ticker: "AAPL_US_EQ",
      type: "MARKET",
    },
    fill: {
      filledAt: "2026-12-16T16:00:00.000Z",
      id,
      price: 110,
      quantity,
      walletImpact: { currency, realisedProfitLoss },
    },
  };
}

const order = { broker_order_id: "7", quantity: 2 };

describe("sell P&L", () => {
  it("estimates against the proportional GBP cost, or not at all", () => {
    expect(estimateSellPnlGbp(position, 1, 110, 1.25)).toBe(13);
    expect(estimateSellPnlGbp(position, 1, 87.5, 1.25)).toBe(-5);
    expect(estimateSellPnlGbp(position, 3, 110, 1.25)).toBeUndefined();
    expect(
      estimateSellPnlGbp(
        {
          ...position,
          walletImpact: { ...position.walletImpact, currency: "EUR" },
        },
        1,
        110,
        1.25,
      ),
    ).toBeUndefined();
  });

  it("sums each fill once and only when the whole order is covered", () => {
    const first = fill(1, 1, 4.1);
    expect(realisedPnlGbp(order, [first, first, fill(2, 1, -1.05)])).toBe(3.05);
    expect(realisedPnlGbp(order, [first])).toBeUndefined();
    expect(realisedPnlGbp(order, [first, fill(2, 1, null)])).toBeUndefined();
    expect(realisedPnlGbp(order, [fill(1, 2, 4, "USD")])).toBeUndefined();
    expect(
      realisedPnlGbp({ broker_order_id: "8", quantity: 2 }, [first]),
    ).toBeUndefined();
  });

  it("records available values, backs off, and ignores unmigrated rows", async () => {
    const row = {
      id: "row-1",
      broker_order_id: "7",
      quantity: 2,
      side: "sell",
      order_type: "stop",
      status: "filled",
    };
    const getOrders = vi.fn(async () => [{ ...row }] as never);
    const setOrderRealisedPnl = vi.fn(async () => true);
    const getRecentOrderHistory = vi.fn(
      async (): Promise<T212HistoricalOrder[]> => [],
    );
    const reconciler = new SellPnlReconciler(
      { getOrders, setOrderRealisedPnl },
      { getRecentOrderHistory },
      "demo",
    );

    await reconciler.tick(0);
    expect(getRecentOrderHistory).not.toHaveBeenCalled();

    getOrders.mockResolvedValue([{ ...row, realised_pnl_gbp: null }] as never);
    await reconciler.tick(0);
    await reconciler.tick(30_000);
    expect(getRecentOrderHistory).toHaveBeenCalledTimes(1);

    getRecentOrderHistory.mockResolvedValue([fill(1, 2, 5)]);
    await reconciler.tick(60_000);
    expect(setOrderRealisedPnl).toHaveBeenCalledWith("row-1", 5);
  });
});
