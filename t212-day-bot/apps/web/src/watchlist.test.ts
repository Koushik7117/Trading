import { describe, expect, it, vi } from "vitest";
import type { WatchlistRow } from "@t212/core/browser";
import { addWatchlistTicker } from "./watchlist.js";

function row(ticker: string, enabled: boolean): WatchlistRow {
  return { ticker, enabled, created_at: "", updated_at: "" };
}

function api(rows: WatchlistRow[], supported = true) {
  return {
    getWatchlist: vi.fn(async () => rows),
    isSupportedTicker: vi.fn(async () => supported),
    setWatchlistTicker: vi.fn(async () => row("AAPL", true)),
  };
}

describe("addWatchlistTicker", () => {
  it("reports a normalized active duplicate without writing or validating support", async () => {
    const client = api([row("AAPL", true)]);
    await expect(addWatchlistTicker(client, " aapl ", "demo")).rejects.toThrow(
      "AAPL is already in your watchlist.",
    );
    expect(client.isSupportedTicker).not.toHaveBeenCalled();
    expect(client.setWatchlistTicker).not.toHaveBeenCalled();
  });

  it("re-enables an existing disabled symbol after checking environment support", async () => {
    const client = api([row("AAPL", false)]);
    await expect(addWatchlistTicker(client, " aapl ", "live")).resolves.toEqual(
      { ticker: "AAPL", reenabled: true },
    );
    expect(client.isSupportedTicker).toHaveBeenCalledWith("AAPL", "live");
    expect(client.setWatchlistTicker).toHaveBeenCalledWith(
      "AAPL",
      true,
      "live",
    );
  });

  it("does not write invalid or unsupported symbols", async () => {
    const client = api([], false);
    await expect(addWatchlistTicker(client, "bad!", "demo")).rejects.toThrow(
      "Enter a valid US stock ticker",
    );
    expect(client.getWatchlist).not.toHaveBeenCalled();
    await expect(addWatchlistTicker(client, "AAPL", "demo")).rejects.toThrow(
      "not in the synced Trading 212 US-equity list",
    );
    expect(client.setWatchlistTicker).not.toHaveBeenCalled();
  });

  it("adds a new supported symbol and surfaces lookup failures", async () => {
    const client = api([]);
    await expect(addWatchlistTicker(client, "aapl", "demo")).resolves.toEqual({
      ticker: "AAPL",
      reenabled: false,
    });
    expect(client.setWatchlistTicker).toHaveBeenCalledWith(
      "AAPL",
      true,
      "demo",
    );
    client.getWatchlist.mockRejectedValueOnce(new Error("Lookup failed"));
    await expect(addWatchlistTicker(client, "MSFT", "demo")).rejects.toThrow(
      "Lookup failed",
    );
    expect(client.setWatchlistTicker).toHaveBeenCalledTimes(1);
  });
});
