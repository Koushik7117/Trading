import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerRpcApi } from "./rpc.js";

afterEach(() => {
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
});
