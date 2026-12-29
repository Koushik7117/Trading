import type { T212Instrument } from "./schemas.js";

const usEquitySuffix = "_US_EQ";
const tickerPattern = /^[A-Z][A-Z0-9.]*$/;

export function getSupportedUsTickerSnapshot(
  instruments: readonly T212Instrument[],
): { symbol: string; ticker: string; name: string | null }[] {
  return instruments.flatMap(({ ticker, name, shortName }) => {
    const normalized = ticker.toUpperCase();
    if (!normalized.endsWith(usEquitySuffix)) {
      return [];
    }

    const symbol = normalized.slice(0, -usEquitySuffix.length);
    if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) {
      return [];
    }
    const displayName = [name, shortName]
      .map((value) => value?.replace(/\p{Cc}/gu, " ").trim())
      .find((value) => value);
    return [
      { symbol, ticker: normalized, name: displayName?.slice(0, 200) ?? null },
    ];
  });
}

export class UnknownTickerError extends Error {
  constructor(ticker: string, reason: string) {
    super(`Unsupported Trading 212 ticker "${ticker}": ${reason}`);
    this.name = "UnknownTickerError";
  }
}

export class TickerMapNotLoadedError extends Error {
  constructor() {
    super(
      "Load or refresh the Trading 212 instrument list before converting tickers.",
    );
    this.name = "TickerMapNotLoadedError";
  }
}

export class UsTickerMap {
  readonly #bySymbol = new Map<string, string>();
  readonly #usTickers = new Set<string>();

  constructor(instruments: readonly T212Instrument[]) {
    for (const instrument of instruments) {
      const ticker = instrument.ticker.toUpperCase();
      if (!ticker.endsWith(usEquitySuffix)) {
        continue;
      }

      const symbol = ticker.slice(0, -usEquitySuffix.length);
      const existingTicker = this.#bySymbol.get(symbol);
      if (existingTicker !== undefined && existingTicker !== ticker) {
        throw new Error(
          `Trading 212 returned multiple US equity instruments for "${symbol}".`,
        );
      }

      this.#bySymbol.set(symbol, ticker);
      this.#usTickers.add(ticker);
    }
  }

  toT212Ticker(symbol: string): string {
    const normalized = symbol.trim().toUpperCase();
    if (normalized.endsWith(usEquitySuffix)) {
      if (this.#usTickers.has(normalized)) {
        return normalized;
      }
      throw new UnknownTickerError(
        symbol,
        "the instrument is not in the US equity list",
      );
    }
    if (!tickerPattern.test(normalized)) {
      throw new UnknownTickerError(symbol, "expected a valid US stock symbol");
    }

    const ticker = this.#bySymbol.get(normalized);
    if (ticker === undefined) {
      throw new UnknownTickerError(
        symbol,
        "no matching Trading 212 instrument ending in _US_EQ was found",
      );
    }
    return ticker;
  }

  fromT212Ticker(ticker: string): string {
    const normalized = ticker.trim().toUpperCase();
    if (!normalized.endsWith(usEquitySuffix)) {
      throw new UnknownTickerError(
        ticker,
        "only _US_EQ instruments are supported",
      );
    }
    if (!this.#usTickers.has(normalized)) {
      throw new UnknownTickerError(
        ticker,
        "the instrument is not in the US equity list",
      );
    }
    return normalized.slice(0, -usEquitySuffix.length);
  }
}
