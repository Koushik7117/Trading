import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerRpcApi } from "./rpc.js";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("typed Supabase RPC API", () => {
  it("uses the RPC endpoint and surfaces database errors", async () => {
    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            code: "42501",
            message: "Worker role required",
          }),
          {
            status: 403,
            headers: { "Content-Type": "application/json" },
          },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);

    const api = createWorkerRpcApi(
      "https://example.supabase.co",
      "test-service-role-key",
    );

    await expect(api.getWatchlist()).rejects.toThrow(
      "Supabase RPC failed (42501): Worker role required",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "/rest/v1/rpc/rpc_get_watchlist",
    );
  });

  it("retries a transient read network failure without changing the RPC request", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValueOnce(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("connection reset"), {
            code: "ECONNRESET",
          }),
        }),
      )
      .mockResolvedValue(
        new Response("true", {
          headers: { "Content-Type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = createWorkerRpcApi("https://example.supabase.co", "test-key");
    const result = api.getSafetyChecks();
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "https://example.supabase.co/rest/v1/rpc/rpc_get_safety_checks",
      "https://example.supabase.co/rest/v1/rpc/rpc_get_safety_checks",
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => init?.method)).toEqual([
      "POST",
      "POST",
    ]);
  });

  it("retries temporary gateway failures only for read-only RPCs", async () => {
    vi.useFakeTimers();
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("unavailable", { status: 503 }))
      .mockResolvedValue(
        new Response("[]", { headers: { "Content-Type": "application/json" } }),
      );
    vi.stubGlobal("fetch", fetchMock);
    const api = createWorkerRpcApi("https://example.supabase.co", "test-key");
    const result = api.getExecutionCards("demo");
    await vi.advanceTimersByTimeAsync(250);
    await expect(result).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe(
      fetchMock.mock.calls[1]?.[1]?.body,
    );
  });

  it("reports the RPC and safe network error code after bounded retries", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("private host detail"), {
          code: "ENOTFOUND",
        }),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = createWorkerRpcApi("https://example.supabase.co", "test-key");
    const result = api.getExecutionIntents();
    const failure = expect(result).rejects.toThrow(
      "rpc_get_execution_intents network request failed (ENOTFOUND)",
    );
    await vi.advanceTimersByTimeAsync(1_000);
    await failure;
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("does not retry mutations when their outcome is unknown", async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError("fetch failed"));
    vi.stubGlobal("fetch", fetchMock);
    const api = createWorkerRpcApi("https://example.supabase.co", "test-key");
    await expect(api.setKillSwitch(true, "demo")).rejects.toThrow(
      "rpc_set_kill_switch network request failed. The operation may have been applied; reconcile before retrying.",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not retry a mutation after a gateway error", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ message: "Gateway unavailable" }), {
        status: 503,
        headers: { "Content-Type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const api = createWorkerRpcApi("https://example.supabase.co", "test-key");
    await expect(api.setKillSwitch(true, "demo")).rejects.toThrow(
      "Gateway unavailable",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("times out a stalled mutation without replaying it", async () => {
    const fetchMock = vi.fn<typeof fetch>((_input, init) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () =>
          reject(init?.signal?.reason),
        );
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    const api = createWorkerRpcApi("https://example.supabase.co", "test-key");
    await expect(api.setKillSwitch(true, "demo")).rejects.toThrow(
      "rpc_set_kill_switch timed out. The operation may have been applied",
    );
    expect(fetchMock).toHaveBeenCalledOnce();
  }, 12_000);
});
