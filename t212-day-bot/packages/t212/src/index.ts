import { getTradingEnvironment, type TradingEnvironment } from "@t212/core";
import { z } from "zod";
import {
  T212ApiError,
  T212AuthenticationError,
  T212NetworkError,
  T212ResponseError,
} from "./errors.js";
import {
  accountSummarySchema,
  historicalOrderSchema,
  instrumentsResponseSchema,
  limitOrderRequestSchema,
  marketOrderRequestSchema,
  orderSchema,
  pendingOrdersResponseSchema,
  positionsResponseSchema,
  stopOrderRequestSchema,
  type T212AccountSummary,
  type T212Instrument,
  type T212HistoricalOrder,
  type T212LimitOrderRequest,
  type T212MarketOrderRequest,
  type T212Order,
  type T212Position,
  type T212StopOrderRequest,
} from "./schemas.js";
import { TickerMapNotLoadedError, UsTickerMap } from "./ticker-map.js";

const apiBaseUrls: Record<TradingEnvironment, string> = {
  demo: "https://demo.trading212.com/api/v0",
  live: "https://live.trading212.com/api/v0",
};
const instrumentCacheTtlMs = 10 * 60 * 1000;
const requestTimeoutMs = 10_000;
const maxRetries = 3;
const rateLimitSafetyMarginMs = 250;
const maxRateLimitWaitMs = 30_000;

export interface RateLimitSnapshot {
  limit: number | null;
  periodSeconds: number | null;
  remaining: number | null;
  resetAtMs: number | null;
  used: number | null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function parseHeaderNumber(headers: Headers, name: string): number | null {
  const value = headers.get(name);
  if (value === null || !/^\d+(?:\.\d+)?$/.test(value.trim())) {
    return null;
  }
  return Number(value);
}

function parseResetAt(headers: Headers): number | null {
  const reset = parseHeaderNumber(headers, "x-ratelimit-reset");
  if (reset === null) {
    return null;
  }
  return reset < 1_000_000_000_000 ? reset * 1000 : reset;
}

function parseRetryAfter(headers: Headers): number | null {
  const value = headers.get("retry-after");
  if (value === null) {
    return null;
  }

  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }

  const retryAt = Date.parse(value);
  return Number.isNaN(retryAt) ? null : Math.max(0, retryAt - Date.now());
}

class RequestRateLimiter {
  #queue: Promise<void> = Promise.resolve();
  readonly #lastRequestAt = new Map<string, number>();
  readonly #blockedUntil = new Map<string, number>();
  #snapshot: RateLimitSnapshot | null = null;

  get snapshot(): RateLimitSnapshot | null {
    return this.#snapshot;
  }

  async run(
    bucket: string,
    minimumIntervalMs: number,
    request: () => Promise<Response>,
  ): Promise<Response> {
    const previous = this.#queue;
    let release!: () => void;
    this.#queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;

    try {
      const lastRequestAt = this.#lastRequestAt.get(bucket) ?? 0;
      const blockedUntil = this.#blockedUntil.get(bucket) ?? 0;
      const now = Date.now();
      if (blockedUntil - now > maxRateLimitWaitMs) {
        throw new RateLimitWaitError();
      }
      await delay(
        Math.max(
          0,
          Math.max(lastRequestAt + minimumIntervalMs, blockedUntil) - now,
        ),
      );
      this.#lastRequestAt.set(bucket, Date.now());

      const response = await request();
      this.#readRateLimitHeaders(bucket, minimumIntervalMs, response.headers);
      if (response.status === 429) {
        const now = Date.now();
        const retryAfter = parseRetryAfter(response.headers) ?? 0;
        const resetAt = parseResetAt(response.headers) ?? 0;
        const waitMs = Math.max(
          retryAfter,
          resetAt - now,
          minimumIntervalMs,
          1_000,
        );
        this.#blockedUntil.set(
          bucket,
          Math.max(
            this.#blockedUntil.get(bucket) ?? 0,
            now + waitMs + rateLimitSafetyMarginMs,
          ),
        );
      }
      return response;
    } finally {
      release();
    }
  }

  retryDelay(headers: Headers, attempt: number): number {
    const retryAfter = parseRetryAfter(headers);
    if (retryAfter !== null) {
      return Math.max(100, retryAfter);
    }

    const resetAt = parseResetAt(headers);
    if (resetAt !== null && resetAt > Date.now()) {
      return Math.max(100, resetAt - Date.now());
    }

    return 250 * 2 ** attempt;
  }

  #readRateLimitHeaders(
    bucket: string,
    minimumIntervalMs: number,
    headers: Headers,
  ): void {
    const limit = parseHeaderNumber(headers, "x-ratelimit-limit");
    const periodSeconds = parseHeaderNumber(headers, "x-ratelimit-period");
    const remaining = parseHeaderNumber(headers, "x-ratelimit-remaining");
    const resetAtMs = parseResetAt(headers);
    const used = parseHeaderNumber(headers, "x-ratelimit-used");

    if (
      limit === null &&
      periodSeconds === null &&
      remaining === null &&
      resetAtMs === null &&
      used === null
    ) {
      return;
    }

    this.#snapshot = { limit, periodSeconds, remaining, resetAtMs, used };

    if (remaining === null) {
      return;
    }
    if (remaining > 0) {
      this.#blockedUntil.delete(bucket);
      return;
    }

    const now = Date.now();
    const fallbackWaitMs =
      periodSeconds === null ? minimumIntervalMs : periodSeconds * 1000;
    this.#blockedUntil.set(
      bucket,
      (resetAtMs !== null && resetAtMs > now
        ? resetAtMs
        : now + fallbackWaitMs) + rateLimitSafetyMarginMs,
    );
  }
}

class RateLimitWaitError extends Error {
  constructor() {
    super("Trading 212 rate-limit reset is more than 30 seconds away.");
  }
}

export class Trading212Client {
  readonly #authorization: string;
  readonly #baseUrl: string;
  readonly #basePath: string;
  readonly #rateLimiter = new RequestRateLimiter();
  #accountSummaryRequest: Promise<T212AccountSummary> | undefined;
  #instrumentRequest: Promise<T212Instrument[]> | undefined;
  #cachedInstruments:
    | { expiresAt: number; values: T212Instrument[]; tickerMap: UsTickerMap }
    | undefined;

  private constructor(
    readonly environment: TradingEnvironment,
    apiKey: string,
    apiSecret: string,
  ) {
    this.#baseUrl = apiBaseUrls[environment];
    this.#basePath = new URL(this.#baseUrl).pathname.replace(/\/$/, "");
    this.#authorization = `Basic ${Buffer.from(`${apiKey}:${apiSecret}`, "utf8").toString("base64")}`;
  }

  static fromEnvironment(
    environment: NodeJS.ProcessEnv = process.env,
  ): Trading212Client {
    const selectedEnvironment = getTradingEnvironment(environment);
    const suffix = selectedEnvironment.toUpperCase();
    const apiKey = environment[`T212_API_KEY_${suffix}`];
    const apiSecret = environment[`T212_API_SECRET_${suffix}`];
    if (!apiKey?.trim() || !apiSecret?.trim()) {
      throw new Error(
        `Set T212_API_KEY_${suffix} and T212_API_SECRET_${suffix} to use the ${selectedEnvironment} API.`,
      );
    }

    return new Trading212Client(selectedEnvironment, apiKey, apiSecret);
  }

  get rateLimit(): RateLimitSnapshot | null {
    return this.#rateLimiter.snapshot;
  }

  getAccountSummary(): Promise<T212AccountSummary> {
    if (this.#accountSummaryRequest === undefined) {
      this.#accountSummaryRequest = this.#getJson(
        "/equity/account/summary",
        accountSummarySchema,
      ).finally(() => {
        this.#accountSummaryRequest = undefined;
      });
    }
    return this.#accountSummaryRequest;
  }

  getPositions(): Promise<T212Position[]> {
    return this.#getJson("/equity/positions", positionsResponseSchema);
  }

  getPendingOrders(): Promise<T212Order[]> {
    return this.#getJson("/equity/orders", pendingOrdersResponseSchema);
  }

  getOrderHistory(ticker: string, limit = 50): Promise<T212HistoricalOrder[]> {
    if (!/^[A-Z0-9.]+_US_EQ$/.test(ticker)) {
      throw new RangeError("Order history requires a US-equity ticker.");
    }
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
      throw new RangeError("Order history limit must be between 1 and 50.");
    }
    return this.getPaginated(
      `/equity/history/orders?limit=${limit}&ticker=${encodeURIComponent(ticker)}`,
      historicalOrderSchema,
    );
  }

  /** Newest first; stops paging once `done` is satisfied or after `maxPages`. */
  getRecentOrderHistory(
    done: (items: readonly T212HistoricalOrder[]) => boolean,
    maxPages = 10,
  ): Promise<T212HistoricalOrder[]> {
    let pages = 0;
    return this.getPaginated(
      "/equity/history/orders?limit=50",
      historicalOrderSchema,
      (items) => ++pages >= maxPages || done(items),
    );
  }

  getOrderById(id: number): Promise<T212Order> {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new RangeError("Order id must be a positive safe integer.");
    }
    return this.#getJson(`/equity/orders/${id}`, orderSchema);
  }

  placeMarketOrder(request: T212MarketOrderRequest): Promise<T212Order> {
    const body = marketOrderRequestSchema.parse(request);
    return this.#writeJson("/equity/orders/market", body);
  }

  placeLimitOrder(request: T212LimitOrderRequest): Promise<T212Order> {
    const body = limitOrderRequestSchema.parse(request);
    return this.#writeJson("/equity/orders/limit", body);
  }

  placeStopOrder(request: T212StopOrderRequest): Promise<T212Order> {
    const body = stopOrderRequestSchema.parse(request);
    return this.#writeJson("/equity/orders/stop", body);
  }

  async cancelOrder(id: number): Promise<void> {
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new RangeError("Order id must be a positive safe integer.");
    }
    const url = this.#resolveUrl(`/equity/orders/${id}`);
    const endpoint = this.#endpoint(url);
    let response: Response;
    try {
      response = await this.#rateLimiter.run(
        endpoint,
        this.#minimumIntervalMs(endpoint, "DELETE"),
        () =>
          fetch(url, {
            method: "DELETE",
            headers: { Authorization: this.#authorization },
            signal: AbortSignal.timeout(requestTimeoutMs),
          }),
      );
    } catch (cause) {
      if (cause instanceof RateLimitWaitError) {
        throw new T212ApiError(
          `${cause.message} (${endpoint})`,
          this.environment,
          endpoint,
          429,
        );
      }
      throw new T212NetworkError(
        `Trading 212 cancellation request for order ${id} failed or timed out; cancellation may still have been accepted.`,
        this.environment,
        endpoint,
        { cause },
      );
    }
    if (!response.ok) {
      await response.arrayBuffer();
      this.#throwApiError(endpoint, response.status);
    }
    await response.arrayBuffer();
  }

  async getInstruments(): Promise<T212Instrument[]> {
    if (
      this.#cachedInstruments !== undefined &&
      this.#cachedInstruments.expiresAt > Date.now()
    ) {
      return this.#cachedInstruments.values;
    }
    if (this.#instrumentRequest !== undefined) {
      return this.#instrumentRequest;
    }

    this.#instrumentRequest = this.#getJson(
      "/equity/metadata/instruments",
      instrumentsResponseSchema,
    )
      .then((instruments) => {
        const tickerMap = new UsTickerMap(instruments);
        this.#cachedInstruments = {
          expiresAt: Date.now() + instrumentCacheTtlMs,
          values: instruments,
          tickerMap,
        };
        return instruments;
      })
      .finally(() => {
        this.#instrumentRequest = undefined;
      });
    return this.#instrumentRequest;
  }

  toT212Ticker(symbol: string): string {
    return this.#getTickerMap().toT212Ticker(symbol);
  }

  fromT212Ticker(ticker: string): string {
    return this.#getTickerMap().fromT212Ticker(ticker);
  }

  async getPaginated<T>(
    path: string,
    itemSchema: z.ZodType<T>,
    stop?: (items: readonly T[]) => boolean,
  ): Promise<T[]> {
    let pageUrl = this.#resolveUrl(path);
    const endpointPath = pageUrl.pathname;
    this.#validatePageLimit(pageUrl);
    const visited = new Set<string>();
    const items: T[] = [];

    while (true) {
      if (visited.has(pageUrl.href)) {
        throw new T212ResponseError(
          "Trading 212 repeated a cursor page path.",
          this.#endpoint(pageUrl),
        );
      }
      visited.add(pageUrl.href);

      const pageSchema = z
        .object({
          items: z.array(itemSchema),
          nextPagePath: z.string().nullable(),
        })
        .passthrough();
      const page = await this.#getJson(pageUrl.href, pageSchema);
      items.push(...page.items);
      if (page.nextPagePath === null || stop?.(items)) {
        return items;
      }

      pageUrl = this.#resolveUrl(page.nextPagePath);
      if (pageUrl.pathname !== endpointPath) {
        throw new T212ResponseError(
          "Trading 212 cursor pagination changed endpoints.",
          this.#endpoint(pageUrl),
        );
      }
      this.#validatePageLimit(pageUrl);
    }
  }

  #getTickerMap(): UsTickerMap {
    if (this.#cachedInstruments === undefined) {
      throw new TickerMapNotLoadedError();
    }
    return this.#cachedInstruments.tickerMap;
  }

  #resolveUrl(path: string): URL {
    const base = new URL(this.#baseUrl);
    let url: URL;
    if (/^https?:\/\//i.test(path)) {
      url = new URL(path);
    } else if (path.startsWith(`${this.#basePath}/`)) {
      url = new URL(path, base.origin);
    } else {
      url = new URL(
        `${this.#basePath}/${path.replace(/^\/+/, "")}`,
        base.origin,
      );
    }

    if (
      url.origin !== base.origin ||
      url.username !== "" ||
      url.password !== "" ||
      !url.pathname.startsWith(`${this.#basePath}/`) ||
      url.hash !== ""
    ) {
      throw new Error(
        "Trading 212 request paths must stay within the API base URL.",
      );
    }
    return url;
  }

  #endpoint(url: URL): string {
    return url.pathname.slice(this.#basePath.length);
  }

  #validatePageLimit(url: URL): void {
    const value = url.searchParams.get("limit");
    if (value === null) {
      return;
    }
    const limit = Number(value);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      throw new RangeError(
        "Trading 212 cursor page limit must be between 1 and 50.",
      );
    }
  }

  async #getJson<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const url = this.#resolveUrl(path);
    const endpoint = this.#endpoint(url);
    const minimumIntervalMs = this.#minimumIntervalMs(endpoint);
    const rateLimitBucket = /^\/equity\/orders\/\d+$/.test(endpoint)
      ? "/equity/orders/{id}"
      : endpoint;
    let response: Response;

    for (let attempt = 0; ; attempt += 1) {
      try {
        response = await this.#rateLimiter.run(
          rateLimitBucket,
          minimumIntervalMs,
          () =>
            fetch(url, {
              method: "GET",
              headers: {
                Accept: "application/json",
                Authorization: this.#authorization,
              },
              signal: AbortSignal.timeout(requestTimeoutMs),
            }),
        );
      } catch (cause) {
        if (cause instanceof RateLimitWaitError) {
          throw new T212ApiError(
            `${cause.message} (${endpoint})`,
            this.environment,
            endpoint,
            429,
          );
        }
        throw new T212NetworkError(
          `Trading 212 request to ${endpoint} failed or timed out.`,
          this.environment,
          endpoint,
          { cause },
        );
      }

      if (response.ok) {
        break;
      }

      if (response.status === 401) {
        await response.arrayBuffer();
        throw new T212AuthenticationError(this.environment, endpoint);
      }

      const canRetry =
        response.status === 429 ||
        (response.status >= 500 && response.status <= 599);
      if (canRetry && attempt < maxRetries) {
        const retryDelay =
          response.status === 429
            ? 0
            : this.#rateLimiter.retryDelay(response.headers, attempt);
        await response.arrayBuffer();
        if (retryDelay > 0) {
          await delay(retryDelay);
        }
        continue;
      }

      await response.arrayBuffer();
      if (response.status === 403) {
        throw new T212ApiError(
          `Trading 212 denied access to ${endpoint}; verify that the API key has the required read permission.`,
          this.environment,
          endpoint,
          response.status,
        );
      }
      throw new T212ApiError(
        `Trading 212 returned HTTP ${response.status} for ${endpoint}.`,
        this.environment,
        endpoint,
        response.status,
      );
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await response.text()) as unknown;
    } catch (cause) {
      throw new T212ResponseError(
        `Trading 212 returned invalid JSON for ${endpoint}.`,
        endpoint,
        { cause },
      );
    }

    const parsed = schema.safeParse(payload);
    if (!parsed.success) {
      throw new T212ResponseError(
        `Trading 212 returned an unexpected response for ${endpoint}: ${parsed.error.message}`,
        endpoint,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  #minimumIntervalMs(
    endpoint: string,
    method: "GET" | "POST" | "DELETE" = "GET",
  ): number {
    if (method === "POST") {
      if (
        endpoint === "/equity/orders/limit" ||
        endpoint === "/equity/orders/stop"
      ) {
        return 2_000;
      }
      if (endpoint === "/equity/orders/market") {
        return 1_200;
      }
    }
    if (method === "DELETE") {
      return 1_200;
    }
    switch (endpoint) {
      case "/equity/account/summary":
        return 5_000 + rateLimitSafetyMarginMs;
      case "/equity/orders":
        return 5_000;
      case "/equity/metadata/instruments":
        return 50_000;
      case "/equity/history/orders":
        return 3_000;
      case "/equity/positions":
        return 1_000;
      default:
        return /^\/equity\/orders\/\d+$/.test(endpoint)
          ? 1_000 + rateLimitSafetyMarginMs
          : 0;
    }
  }

  async #writeJson(path: string, body: unknown): Promise<T212Order> {
    const url = this.#resolveUrl(path);
    const endpoint = this.#endpoint(url);
    let response: Response;
    try {
      response = await this.#rateLimiter.run(
        endpoint,
        this.#minimumIntervalMs(endpoint, "POST"),
        () =>
          fetch(url, {
            method: "POST",
            headers: {
              Accept: "application/json",
              Authorization: this.#authorization,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(requestTimeoutMs),
          }),
      );
    } catch (cause) {
      if (cause instanceof RateLimitWaitError) {
        throw new T212ApiError(
          `${cause.message} (${endpoint})`,
          this.environment,
          endpoint,
          429,
        );
      }
      throw new T212NetworkError(
        `Trading 212 order submission to ${endpoint} failed or timed out; the order may still have been accepted.`,
        this.environment,
        endpoint,
        { cause },
      );
    }

    if (!response.ok) {
      await response.arrayBuffer();
      this.#throwApiError(endpoint, response.status);
    }

    let payload: unknown;
    try {
      payload = JSON.parse(await response.text()) as unknown;
    } catch (cause) {
      throw new T212ResponseError(
        `Trading 212 returned invalid JSON for ${endpoint}; the order may have been accepted.`,
        endpoint,
        { cause },
      );
    }
    const parsed = orderSchema.safeParse(payload);
    if (!parsed.success) {
      throw new T212ResponseError(
        `Trading 212 returned an unexpected response for ${endpoint}: ${parsed.error.message}; the order may have been accepted.`,
        endpoint,
        { cause: parsed.error },
      );
    }
    return parsed.data;
  }

  #throwApiError(endpoint: string, status: number): never {
    if (status === 401) {
      throw new T212AuthenticationError(this.environment, endpoint);
    }
    if (status === 403) {
      throw new T212ApiError(
        `Trading 212 denied access to ${endpoint}; verify that the API key has the required permission.`,
        this.environment,
        endpoint,
        status,
      );
    }
    throw new T212ApiError(
      `Trading 212 returned HTTP ${status} for ${endpoint}.`,
      this.environment,
      endpoint,
      status,
    );
  }
}

export {
  T212ApiError,
  T212AuthenticationError,
  T212NetworkError,
  T212ResponseError,
};
export {
  getSupportedUsTickerSnapshot,
  TickerMapNotLoadedError,
  UnknownTickerError,
  UsTickerMap,
} from "./ticker-map.js";
export type {
  T212AccountSummary,
  T212Instrument,
  T212HistoricalOrder,
  T212LimitOrderRequest,
  T212MarketOrderRequest,
  T212Order,
  T212Position,
  T212StopOrderRequest,
} from "./schemas.js";
