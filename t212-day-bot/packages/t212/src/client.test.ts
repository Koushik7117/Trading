import { readFileSync } from "node:fs";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { z } from "zod";
import {
  getSupportedUsTickerSnapshot,
  T212ResponseError,
  Trading212Client,
  UnknownTickerError,
} from "./index.js";

const demoApi = "https://demo.trading212.com/api/v0";
const server = setupServer();

function readFixture(name: string) {
  return JSON.parse(
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"),
  );
}

function makeClient(): Trading212Client {
  return Trading212Client.fromEnvironment({
    T212_ENV: "demo",
    T212_API_KEY_DEMO: "test-demo-api-key",
    T212_API_SECRET_DEMO: "test-demo-api-secret",
  });
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.resetHandlers();
});
afterAll(() => server.close());

describe("Trading212Client", () => {
  it("creates a normalized snapshot of supported US equity symbols", () => {
    expect(
      getSupportedUsTickerSnapshot([
        { ticker: "avgo_us_eq", name: " Broadcom Inc. " },
        { ticker: "AAPL_US_EQ", name: " ", shortName: "Apple" },
        { ticker: "MSFT_US_EQ", name: " \n " },
        { ticker: "NVDA_US_EQ", name: "Nvidia\nCorporation" },
        { ticker: "VUSA_GB_ETF" },
        { ticker: "INVALID-_US_EQ" },
      ]),
    ).toEqual([
      { symbol: "AVGO", ticker: "AVGO_US_EQ", name: "Broadcom Inc." },
      { symbol: "AAPL", ticker: "AAPL_US_EQ", name: "Apple" },
      { symbol: "MSFT", ticker: "MSFT_US_EQ", name: null },
      { symbol: "NVDA", ticker: "NVDA_US_EQ", name: "Nvidia Corporation" },
    ]);
  });

  it("uses Basic auth and validates the documented read endpoint responses", async () => {
    let instrumentRequests = 0;
    server.use(
      http.get(`${demoApi}/equity/account/summary`, ({ request }) => {
        expect(request.method).toBe("GET");
        expect(request.headers.get("authorization")).toBe(
          `Basic ${Buffer.from("test-demo-api-key:test-demo-api-secret").toString("base64")}`,
        );
        return HttpResponse.json(readFixture("account-summary.json"));
      }),
      http.get(`${demoApi}/equity/positions`, () =>
        HttpResponse.json(readFixture("positions.json")),
      ),
      http.get(`${demoApi}/equity/orders`, () =>
        HttpResponse.json(readFixture("pending-orders.json")),
      ),
      http.get(`${demoApi}/equity/orders/42`, () =>
        HttpResponse.json(readFixture("order-by-id.json")),
      ),
      http.get(`${demoApi}/equity/metadata/instruments`, () => {
        instrumentRequests += 1;
        return HttpResponse.json(readFixture("instruments.json"));
      }),
    );

    const client = makeClient();
    const summary = await client.getAccountSummary();
    expect(summary.currency).toBe("GBP");
    expect(summary.cash.availableToTrade).toBe(1250.5);
    expect((await client.getPositions())[0]?.instrument.ticker).toBe(
      "AAPL_US_EQ",
    );
    expect((await client.getPendingOrders())[0]?.id).toBe(42);
    expect((await client.getOrderById(42)).status).toBe("NEW");

    await Promise.all([client.getInstruments(), client.getInstruments()]);
    expect(instrumentRequests).toBe(1);
    expect(client.toT212Ticker("NVDA")).toBe("NVDA_US_EQ");
    expect(client.fromT212Ticker("AAPL_US_EQ")).toBe("AAPL");
    expect(() => client.toT212Ticker("UNKNOWN")).toThrow(UnknownTickerError);
    expect(() => client.fromT212Ticker("VUSA_GB_ETF")).toThrow(
      UnknownTickerError,
    );
    expect(client.rateLimit).toBeNull();
  });

  it("accepts null FX impact values in broker positions", async () => {
    const positions = readFixture("positions.json");
    positions[0].walletImpact.fxImpact = null;
    server.use(
      http.get(`${demoApi}/equity/positions`, () =>
        HttpResponse.json(positions),
      ),
    );

    await expect(makeClient().getPositions()).resolves.toMatchObject([
      { walletImpact: { fxImpact: null } },
    ]);
  });

  it("refreshes expired instruments while keeping conversions usable during a cycle", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T13:00:00Z"));
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () =>
          new Response(JSON.stringify(readFixture("instruments.json"))),
      );
    const client = makeClient();
    const first = client.getInstruments();
    await vi.advanceTimersByTimeAsync(0);
    await first;

    vi.setSystemTime(Date.now() + 600_000);
    expect(client.toT212Ticker("NVDA")).toBe("NVDA_US_EQ");
    const refresh = client.getInstruments();
    await vi.advanceTimersByTimeAsync(0);
    await refresh;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("submits documented order requests with signed quantities and cancels by id", async () => {
    const calls: { method: string; path: string; body: unknown }[] = [];
    server.use(
      http.post(`${demoApi}/equity/orders/market`, async ({ request }) => {
        calls.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return HttpResponse.json(readFixture("order-by-id.json"));
      }),
      http.post(`${demoApi}/equity/orders/limit`, async ({ request }) => {
        calls.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return HttpResponse.json(readFixture("order-by-id.json"));
      }),
      http.post(`${demoApi}/equity/orders/stop`, async ({ request }) => {
        calls.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: await request.json(),
        });
        return HttpResponse.json({
          ...readFixture("order-by-id.json"),
          id: 43,
          quantity: -1,
          side: "SELL",
          stopPrice: 110,
          type: "STOP",
        });
      }),
      http.delete(`${demoApi}/equity/orders/42`, ({ request }) => {
        calls.push({
          method: request.method,
          path: new URL(request.url).pathname,
          body: null,
        });
        return new HttpResponse(null, { status: 200 });
      }),
    );

    const client = makeClient();
    await client.placeMarketOrder({
      ticker: "AAPL_US_EQ",
      quantity: 1,
      extendedHours: false,
    });
    await client.placeLimitOrder({
      ticker: "AAPL_US_EQ",
      quantity: 1,
      limitPrice: 120,
      timeValidity: "DAY",
    });
    const stop = await client.placeStopOrder({
      ticker: "AAPL_US_EQ",
      quantity: -1,
      stopPrice: 110,
      timeValidity: "GOOD_TILL_CANCEL",
    });
    await client.cancelOrder(42);

    expect(calls.map(({ method, path }) => [method, path])).toEqual([
      ["POST", "/api/v0/equity/orders/market"],
      ["POST", "/api/v0/equity/orders/limit"],
      ["POST", "/api/v0/equity/orders/stop"],
      ["DELETE", "/api/v0/equity/orders/42"],
    ]);
    expect(calls[2]?.body).toMatchObject({ quantity: -1, stopPrice: 110 });
    expect(stop.side).toBe("SELL");
  });

  it("retrieves validated historical fills for submission reconciliation", async () => {
    server.use(
      http.get(`${demoApi}/equity/history/orders`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("ticker")).toBe(
          "AAPL_US_EQ",
        );
        return HttpResponse.json({
          items: [
            {
              order: {
                ...readFixture("order-by-id.json"),
                status: "FILLED",
                filledQuantity: 1,
                filledValue: 175.1,
              },
              fill: {
                filledAt: "2026-01-15T10:06:00Z",
                id: 501,
                price: 175.1,
                quantity: 1,
              },
            },
          ],
          nextPagePath: null,
        });
      }),
    );

    await expect(
      makeClient().getOrderHistory("AAPL_US_EQ"),
    ).resolves.toMatchObject([
      {
        order: { id: 42, status: "FILLED" },
        fill: { id: 501, price: 175.1, quantity: 1 },
      },
    ]);
  });

  it("normalizes signed sell fills and accepts zero-quantity history records", async () => {
    const fill = {
      filledAt: "2026-01-15T10:06:00Z",
      id: 501,
      price: 175.1,
    };
    const sellOrder = {
      ...readFixture("order-by-id.json"),
      quantity: -1,
      side: "SELL",
      status: "FILLED",
    };
    server.use(
      http.get(`${demoApi}/equity/history/orders`, () =>
        HttpResponse.json({
          items: [
            { order: sellOrder, fill: { ...fill, quantity: -1 } },
            { order: sellOrder, fill: { ...fill, id: 502, quantity: 0 } },
          ],
          nextPagePath: null,
        }),
      ),
    );

    const history = await makeClient().getOrderHistory("AAPL_US_EQ");
    expect(history.map((item) => item.fill?.quantity)).toEqual([1, 0]);
    expect(history[0]?.order.quantity).toBe(-1);
  });

  it("rejects a negative fill quantity for a buy order", async () => {
    server.use(
      http.get(`${demoApi}/equity/history/orders`, () =>
        HttpResponse.json({
          items: [
            {
              order: readFixture("order-by-id.json"),
              fill: {
                filledAt: "2026-01-15T10:06:00Z",
                id: 501,
                price: 175.1,
                quantity: -1,
              },
            },
          ],
          nextPagePath: null,
        }),
      ),
    );

    await expect(makeClient().getOrderHistory("AAPL_US_EQ")).rejects.toThrow(
      "A negative fill quantity requires a sell order.",
    );
  });

  it("does not retry non-idempotent order submissions after rate limiting", async () => {
    let requests = 0;
    server.use(
      http.post(`${demoApi}/equity/orders/market`, () => {
        requests += 1;
        return HttpResponse.json({ error: "limited" }, { status: 429 });
      }),
    );

    await expect(
      makeClient().placeMarketOrder({
        ticker: "AAPL_US_EQ",
        quantity: 1,
      }),
    ).rejects.toMatchObject({
      name: "T212ApiError",
      status: 429,
    });
    expect(requests).toBe(1);
  });

  it("does not retry 401 and reports the ISA API-key issue clearly", async () => {
    let requests = 0;
    server.use(
      http.get(`${demoApi}/equity/account/summary`, () => {
        requests += 1;
        return HttpResponse.json(readFixture("unauthorized.json"), {
          status: 401,
        });
      }),
    );

    const request = makeClient().getAccountSummary();
    await expect(request).rejects.toMatchObject({
      message: expect.stringContaining("ISA-key authorization issues"),
      name: "T212AuthenticationError",
      status: 401,
    });
    expect(requests).toBe(1);
  });

  it("keeps live mode behind the explicit environment guard", () => {
    expect(() =>
      Trading212Client.fromEnvironment({
        T212_ENV: "live",
        T212_API_KEY_LIVE: "test-live-key",
        T212_API_SECRET_LIVE: "test-live-secret",
      }),
    ).toThrow(/T212_ALLOW_LIVE=true/);
  });

  it("rejects malformed response payloads instead of returning partial data", async () => {
    server.use(
      http.get(`${demoApi}/equity/account/summary`, () =>
        HttpResponse.json({ currency: "GBP" }),
      ),
    );

    await expect(makeClient().getAccountSummary()).rejects.toBeInstanceOf(
      T212ResponseError,
    );
  });

  it("backs off on 429 and follows validated cursor pages", async () => {
    let requests = 0;
    const resetAt = Math.ceil(Date.now() / 1000) + 1;
    server.use(
      http.get(`${demoApi}/equity/history/orders`, ({ request }) => {
        requests += 1;
        if (requests === 1) {
          return HttpResponse.json(readFixture("rate-limited.json"), {
            status: 429,
            headers: {
              "retry-after": "1",
              "x-ratelimit-limit": "10",
              "x-ratelimit-period": "60",
              "x-ratelimit-remaining": "0",
              "x-ratelimit-reset": String(resetAt),
              "x-ratelimit-used": "10",
            },
          });
        }

        const cursor = new URL(request.url).searchParams.get("cursor");
        return HttpResponse.json(
          readFixture(
            cursor === "next" ? "history-page-2.json" : "history-page-1.json",
          ),
        );
      }),
    );

    const client = makeClient();
    const startedAt = Date.now();
    const items = await client.getPaginated(
      "/equity/history/orders?limit=2",
      z.object({ id: z.number(), ticker: z.string() }).passthrough(),
    );

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(requests).toBe(3);
    expect(items.map((item) => item.id)).toEqual([501, 502]);
    expect(client.rateLimit).toMatchObject({
      limit: 10,
      periodSeconds: 60,
      remaining: 0,
      used: 10,
    });
    expect(client.rateLimit?.resetAtMs).not.toBeNull();
  }, 10_000);

  it("shares only in-flight account summary reads and fetches fresh data afterwards", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T13:00:00Z"));
    let finish!: (response: Response) => void;
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(
        () =>
          new Promise<Response>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(
        new Response(JSON.stringify(readFixture("account-summary.json"))),
      );
    const client = makeClient();
    const first = client.getAccountSummary();
    const overlapping = client.getAccountSummary();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finish(new Response(JSON.stringify(readFixture("account-summary.json"))));
    await expect(Promise.all([first, overlapping])).resolves.toHaveLength(2);

    const next = client.getAccountSummary();
    await vi.advanceTimersByTimeAsync(5_249);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await next;
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("spaces order-status reads across IDs with a rate-limit margin", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T13:00:00Z"));
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(
        async () =>
          new Response(JSON.stringify(readFixture("order-by-id.json"))),
      );
    const client = makeClient();
    const first = client.getOrderById(42);
    const second = client.getOrderById(43);
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_249);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.all([first, second]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shares a 429 cooldown with queued reads while preserving request ordering", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T13:00:00Z"));
    let historyRequests = 0;
    let positionRequests = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      if (String(input).includes("/equity/positions")) {
        positionRequests += 1;
        return new Response(JSON.stringify(readFixture("positions.json")));
      }
      historyRequests += 1;
      return historyRequests === 1
        ? new Response("{}", { status: 429, headers: { "retry-after": "10" } })
        : new Response(JSON.stringify({ items: [], nextPagePath: null }));
    });

    const client = makeClient();
    const first = client.getOrderHistory("AAPL_US_EQ");
    const queued = client.getOrderHistory("MSFT_US_EQ");
    await vi.advanceTimersByTimeAsync(0);
    expect(historyRequests).toBe(1);
    const positions = client.getPositions();
    await vi.advanceTimersByTimeAsync(10_249);
    expect(historyRequests).toBe(1);
    expect(positionRequests).toBe(0);
    await vi.advanceTimersByTimeAsync(3_010);
    await Promise.all([first, queued, positions]);
    expect(historyRequests).toBe(3);
    expect(positionRequests).toBe(1);
  });

  it("surfaces long rate-limit waits instead of indefinitely stalling a safety read", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-22T13:00:00Z"));
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response("{}", { status: 429, headers: { "retry-after": "3600" } }),
      )
      .mockResolvedValue(
        new Response(JSON.stringify(readFixture("account-summary.json"))),
      );
    const client = makeClient();
    const result = client.getAccountSummary();
    const failure = expect(result).rejects.toMatchObject({
      name: "T212ApiError",
      status: 429,
      message: expect.stringContaining("more than 30 seconds"),
    });
    await vi.advanceTimersByTimeAsync(0);
    await failure;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(client.getAccountSummary()).rejects.toMatchObject({
      status: 429,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_250);
    const recovered = client.getAccountSummary();
    await vi.advanceTimersByTimeAsync(0);
    await expect(recovered).resolves.toMatchObject({ currency: "GBP" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries 5xx responses with exponential backoff", async () => {
    let requests = 0;
    server.use(
      http.get(`${demoApi}/equity/history/orders`, () => {
        requests += 1;
        if (requests === 1) {
          return HttpResponse.json(
            { error: "temporary failure" },
            {
              status: 503,
            },
          );
        }
        return HttpResponse.json({
          items: [{ id: 502, ticker: "NVDA_US_EQ" }],
          nextPagePath: null,
        });
      }),
    );

    const startedAt = Date.now();
    await makeClient().getPaginated(
      "/equity/history/orders?limit=2",
      z.object({ id: z.number(), ticker: z.string() }).passthrough(),
    );

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
    expect(requests).toBe(2);
  }, 10_000);
});
