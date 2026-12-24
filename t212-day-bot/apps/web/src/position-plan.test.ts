import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  OrderRow,
  PositionSnapshotRow,
  TradeCardRow,
} from "@t212/core/browser";
import { getPositionPlan } from "./position-plan.js";
import { TodayPage } from "./Dashboard.js";

const position: PositionSnapshotRow = {
  environment: "demo",
  ticker: "AVGO",
  instrument_ticker: "AVGO_US_EQ",
  quantity: 2,
  quantity_available: 0,
  current_price: 110,
  average_price: 100,
  unrealized_pnl: 20,
  currency: "USD",
  as_of: "2026-12-22T19:00:00Z",
  gbp_usd: 1.25,
};

const card: TradeCardRow = {
  id: "card-1",
  ticker: "AVGO",
  side: "buy",
  quantity: 2,
  reference_price: 99,
  entry_type: "limit",
  limit_price: 101,
  stop_price: 95,
  target_price: 110,
  max_loss_gbp: 8,
  setup_name: "orb",
  candidate_source: "watchlist",
  mover_data: null,
  time_machine_odds: null,
  headlines: [],
  environment: "demo",
  expires_at: null,
  fingerprint: "test",
  status: "protected",
  candidate_date: "2026-12-22",
  created_at: "2026-12-22T18:00:00Z",
  updated_at: "2026-12-22T18:30:00Z",
};

const entry: OrderRow = {
  id: "order-1",
  card_id: "card-1",
  broker_order_id: "123",
  order_type: "entry",
  status: "filled",
  side: "buy",
  quantity: 2,
  fill_price: 100,
  created_at: "2026-12-22T18:00:00Z",
  updated_at: "2026-12-22T18:30:00Z",
  filled_at: "2026-12-22T18:30:00Z",
};

describe("position plan", () => {
  it("uses the recorded fill and snapshot FX to estimate target profit", () => {
    expect(getPositionPlan(position, [card], [entry])).toEqual({
      limitPrice: 101,
      fillPrice: 100,
      stopPrice: 95,
      targetPrice: 110,
      maxLossGbp: 8,
      targetProfitGbp: 16,
      targetProfitPct: 10,
    });
  });

  it("does not attribute an ambiguous or incomplete position to a card", () => {
    expect(
      getPositionPlan(position, [card, { ...card, id: "card-2" }], [entry]),
    ).toBeNull();
    expect(
      getPositionPlan({ ...position, quantity: 3 }, [card], [entry]),
    ).toBeNull();
    expect(
      getPositionPlan({ ...position, average_price: 102 }, [card], [entry]),
    ).toBeNull();
    expect(getPositionPlan(position, [card], [])).toBeNull();
    expect(
      getPositionPlan(position, [card], [entry, { ...entry, id: "order-2" }]),
    ).toBeNull();
    expect(
      getPositionPlan(
        { ...position, as_of: "2026-12-22T18:00:00Z" },
        [card],
        [entry],
      ),
    ).toBeNull();
    expect(
      getPositionPlan(position, [{ ...card, environment: "live" }], [entry]),
    ).toBeNull();
  });

  it("preserves known plan values when FX or the target is missing", () => {
    expect(
      getPositionPlan({ ...position, gbp_usd: null }, [card], [entry]),
    ).toMatchObject({
      targetProfitGbp: null,
      targetProfitPct: 10,
    });
    expect(
      getPositionPlan(position, [{ ...card, target_price: null }], [entry]),
    ).toMatchObject({
      targetProfitGbp: null,
      targetProfitPct: null,
    });
    expect(
      getPositionPlan({ ...position, gbp_usd: 0 }, [card], [entry])
        ?.targetProfitGbp,
    ).toBeNull();
  });

  it("shows a negative estimate when the planned target is below the fill", () => {
    expect(
      getPositionPlan(position, [{ ...card, target_price: 90 }], [entry]),
    ).toMatchObject({
      targetProfitGbp: -16,
      targetProfitPct: -10,
    });
  });

  it("renders position prices in the requested order and styles live values", () => {
    const markup = renderToStaticMarkup(
      createElement(TodayPage, {
        dailyLimit: 50,
        data: {
          killSwitch: false,
          safetyChecks: true,
          cards: [card],
          positions: [position],
          orders: [entry],
          dayState: null,
          watchlist: [],
          audit: [],
        },
        now: Date.parse(position.as_of),
        onRefresh: async () => {},
      }),
    );
    const fillPriceIndex = markup.indexOf("<th>Fill price</th>");
    const stopPriceIndex = markup.indexOf("<th>Stop price</th>");
    const currentPriceIndex = markup.indexOf("<th>Current price</th>");
    const targetPriceIndex = markup.indexOf("<th>Target price</th>");
    expect(markup).not.toContain("Limit price");
    expect(fillPriceIndex).toBeLessThan(stopPriceIndex);
    expect(stopPriceIndex).toBeLessThan(currentPriceIndex);
    expect(currentPriceIndex).toBeLessThan(targetPriceIndex);
    for (const text of [
      "Fill price",
      "Stop price",
      "Target price",
      "Max loss",
      "Target profit(£)",
      "Target profit(%)",
      "<td>$100.00</td>",
      "<td>$95.00</td>",
      "<td>$110.00</td>",
      "<td>£8.00</td>",
      "<td>£16.00</td>",
      "<td>10.00%</td>",
      '<span class="current-price">US$110.00</span>',
      '<span class="positive">US$20.00</span>',
    ]) {
      expect(markup).toContain(text);
    }
  });

  it("styles negative unrealized P&L in red", () => {
    const markup = renderToStaticMarkup(
      createElement(TodayPage, {
        dailyLimit: 50,
        data: {
          killSwitch: false,
          safetyChecks: true,
          cards: [card],
          positions: [{ ...position, unrealized_pnl: -1 }],
          orders: [entry],
          dayState: null,
          watchlist: [],
          audit: [],
        },
        now: Date.parse(position.as_of),
        onRefresh: async () => {},
      }),
    );
    expect(markup).toContain('<span class="negative">-US$1.00</span>');
  });

  it("shows the latest pre-market discovery report", () => {
    const markup = renderToStaticMarkup(
      createElement(TodayPage, {
        dailyLimit: 50,
        data: {
          killSwitch: false,
          safetyChecks: true,
          cards: [],
          positions: [],
          orders: [],
          dayState: null,
          watchlist: [],
          audit: [
            {
              id: "report",
              occurred_at: "2026-12-22T14:15:00Z",
              environment: "demo",
              card_id: null,
              event_type: "market_movers.premarket",
              details: {
                movers: [
                  {
                    ticker: "AMD",
                    price: 120,
                    change_pct: 8.5,
                    volume: 100000,
                  },
                ],
              },
              actor_email: null,
            },
          ],
        },
        now: Date.parse(position.as_of),
        onRefresh: async () => {},
      }),
    );
    expect(markup).toContain("Pre-market movers");
    expect(markup).toContain("<td>AMD</td>");
    expect(markup).toContain("<td>8.50%</td>");
  });

  it("separates recent orders by London day", () => {
    const markup = renderToStaticMarkup(
      createElement(TodayPage, {
        dailyLimit: 50,
        data: {
          killSwitch: false,
          safetyChecks: true,
          cards: [card],
          positions: [],
          orders: [
            entry,
            {
              ...entry,
              id: "order-yesterday",
              created_at: "2026-12-21T18:00:00Z",
            },
          ],
          dayState: null,
          watchlist: [],
          audit: [],
        },
        now: Date.parse("2026-12-22T19:00:00Z"),
        onRefresh: async () => {},
      }),
    );
    const cardHeaderIndex = markup.indexOf("<th>Card</th>");
    const orderHeaderIndex = markup.indexOf("<th>Order</th>");
    expect(cardHeaderIndex).toBeLessThan(orderHeaderIndex);
    expect(markup).toContain('<span class="order-status-filled">filled</span>');
    expect(markup).toContain('<th colSpan="7" scope="rowgroup">Today</th>');
    expect(markup).toContain('<th colSpan="7" scope="rowgroup">Yesterday</th>');
    expect(markup.indexOf(">Today</th>")).toBeLessThan(
      markup.indexOf(">Yesterday</th>"),
    );
  });
});
