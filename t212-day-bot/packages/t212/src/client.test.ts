import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { z } from "zod";
import {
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
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("Trading212Client", () => {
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
        return HttpResponse.json(readFixture("history-page-2.json"));
      }),
    );

    const startedAt = Date.now();
    await makeClient().getPaginated(
      "/equity/history/orders?limit=2",
      z.object({ id: z.number(), ticker: z.string() }).passthrough(),
    );

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(200);
    expect(requests).toBe(2);
  });
});
