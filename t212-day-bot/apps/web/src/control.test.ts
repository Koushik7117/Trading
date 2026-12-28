import { describe, expect, it, vi } from "vitest";
import { ControlError, relayRequest } from "./control.js";

describe("remote control relay", () => {
  it("sends a config change once and returns its result", async () => {
    const api = {
      submitControlRequest: vi.fn(async () => "request-id"),
      getControlResult: vi.fn(async () => ({
        state: "done",
        expired: false,
        response: { status: 200, body: { revision: "new" } },
      })),
    };
    const result = await relayRequest(api, "/api/config", {
      method: "PUT",
      body: JSON.stringify({ revision: "old", config: {} }),
    });
    expect(result).toEqual({ revision: "new" });
    expect(api.submitControlRequest).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      "save_config",
      { revision: "old", config: {} },
    );
  });

  it("surfaces config validation issues", async () => {
    const api = {
      submitControlRequest: vi.fn(async () => "request-id"),
      getControlResult: vi.fn(async () => ({
        state: "done",
        expired: false,
        response: {
          status: 422,
          body: {
            error: "Invalid config",
            issues: [{ path: "risk", message: "Invalid" }],
          },
        },
      })),
    };
    await expect(relayRequest(api, "/api/config")).rejects.toMatchObject({
      message: "Invalid config",
      issues: [{ path: "risk", message: "Invalid" }],
    } satisfies Partial<ControlError>);
  });

  it("reports an offline service and never retries a request whose result is unknown", async () => {
    const api = {
      submitControlRequest: vi.fn(async () => "request-id"),
      getControlResult: vi
        .fn()
        .mockResolvedValueOnce({ state: "pending", expired: true })
        .mockRejectedValueOnce(new Error("network failed")),
    };
    await expect(relayRequest(api, "/api/worker")).rejects.toThrow(
      "did not respond",
    );
    await expect(
      relayRequest(api, "/api/worker/start", { method: "POST" }),
    ).rejects.toThrow("may have executed");
    expect(api.submitControlRequest).toHaveBeenCalledTimes(2);
    expect(api.getControlResult).toHaveBeenCalledTimes(2);
  });
});
