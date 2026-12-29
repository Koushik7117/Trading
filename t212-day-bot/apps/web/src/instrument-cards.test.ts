import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TradeCardRow, WatchlistRow } from "@t212/core/browser";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ApprovalsPage, WatchlistCard } from "./Dashboard.js";

let TradeCard: typeof import("./App.js").TradeCard;
beforeAll(async () => {
  vi.stubGlobal("window", { location: { search: "" } });
  ({ TradeCard } = await import("./App.js"));
});
afterAll(() => vi.unstubAllGlobals());

const card: TradeCardRow = {
  id: "card-1",
  ticker: "AAPL",
  instrument_name: "Apple & Co.",
  side: "sell",
  quantity: 1,
  reference_price: 100,
  entry_type: "market",
  limit_price: null,
  stop_price: null,
  target_price: null,
  max_loss_gbp: 0,
  setup_name: "flat-by-close",
  candidate_source: "watchlist",
  mover_data: null,
  time_machine_odds: null,
  headlines: [],
  environment: "demo",
  expires_at: null,
  fingerprint: "test",
  status: "notified",
  candidate_date: "2026-12-29",
  created_at: "2026-12-29T00:00:00Z",
  updated_at: "2026-12-29T00:00:00Z",
};
const watchlistItem: WatchlistRow = {
  ticker: "AAPL",
  enabled: true,
  created_at: "",
  updated_at: "",
};

describe("instrument names on cards", () => {
  it.each(["order", "stop_replace"] as const)(
    "shows the name on the dashboard and approval page for %s cards",
    (cardKind) => {
      const currentCard = { ...card, card_kind: cardKind };
      const approval = renderToStaticMarkup(
        createElement(TradeCard, {
          card: currentCard,
          action: null,
          secondsRemaining: 60,
          submitting: false,
          onDecide: async () => {},
        }),
      );
      const dashboard = renderToStaticMarkup(
        createElement(ApprovalsPage, {
          cards: [currentCard],
          now: Date.now(),
        }),
      );
      expect(approval).toContain("AAPL — Apple &amp; Co.");
      expect(dashboard).toContain("AAPL — Apple &amp; Co.");
    },
  );

  it.each([true, false])(
    "shows the name on enabled=%s watchlist cards",
    (enabled) => {
      const markup = renderToStaticMarkup(
        createElement(WatchlistCard, {
          item: { ...watchlistItem, enabled },
          busy: null,
          instrumentName: "Apple Inc.",
          onToggle: async () => {},
        }),
      );
      expect(markup).toContain("AAPL — Apple Inc.");
    },
  );

  it("keeps the ticker when no name is available", () => {
    const unnamed = { ...card, instrument_name: null };
    const approval = renderToStaticMarkup(
      createElement(TradeCard, {
        card: unnamed,
        action: null,
        secondsRemaining: 60,
        submitting: false,
        onDecide: async () => {},
      }),
    );
    const dashboard = renderToStaticMarkup(
      createElement(ApprovalsPage, { cards: [unnamed], now: Date.now() }),
    );
    expect(approval).toContain("SELL 1 AAPL</h2>");
    expect(dashboard).toContain("SELL 1 AAPL</h3>");
    const markup = renderToStaticMarkup(
      createElement(WatchlistCard, {
        item: watchlistItem,
        busy: null,
        onToggle: async () => {},
      }),
    );
    expect(markup).toContain("<strong>AAPL</strong>");
  });
});
