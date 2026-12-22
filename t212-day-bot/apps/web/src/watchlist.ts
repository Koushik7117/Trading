import type { BrowserRpcApi } from "@t212/core/browser";

type WatchlistApi = Pick<
  BrowserRpcApi,
  "getWatchlist" | "isSupportedTicker" | "setWatchlistTicker"
>;

export async function addWatchlistTicker(
  api: WatchlistApi,
  input: string,
  environment: "demo" | "live",
): Promise<{ ticker: string; reenabled: boolean }> {
  const ticker = input.trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(ticker)) {
    throw new Error("Enter a valid US stock ticker, such as AAPL.");
  }
  const watchlist = await api.getWatchlist();
  const existing = watchlist.find(
    (item) => item.ticker.toUpperCase() === ticker,
  );
  if (existing?.enabled) {
    throw new Error(`${ticker} is already in your watchlist.`);
  }
  if (!(await api.isSupportedTicker(ticker, environment))) {
    throw new Error(
      `That symbol is not in the synced Trading 212 US-equity list for ${environment}. Run npm run t212:sync-instruments -- ${ticker} to refresh it, then try again. If it is still missing, Trading 212 did not return it for this environment.`,
    );
  }
  await api.setWatchlistTicker(ticker, true, environment);
  return { ticker, reenabled: existing !== undefined };
}
