import { describe, expect, it, vi } from "vitest";
import type { ControlRelayWorkerApi, Json } from "@t212/core";
import type { ControlServerOptions } from "./control-server.js";
import {
  processControlRelayRequest,
  startControlRelay,
} from "./control-relay.js";
import { WorkerSupervisor } from "./supervisor.js";

function setup(claim: Json) {
  const supervisor = new WorkerSupervisor({
    spawnWorker: vi.fn(),
    isExternalRunning: async () => false,
    configRevision: () => "revision",
    stopTimeoutMs: () => 1,
  });
  const options: ControlServerOptions = {
    supervisor,
    configPath: "unused",
    environment: () => "demo",
    authorize: async () => true,
    onError: vi.fn(),
  };
  const api: ControlRelayWorkerApi = {
    claimControlRequest: vi.fn(async () => claim),
    finishControlRequest: vi.fn(async () => true),
  };
  return { api, options, supervisor };
}

function request(operation: string, expiresAt = Date.now() + 10_000): Json {
  return {
    lease: true,
    id: "request",
    operation,
    payload: {},
    expires_at: new Date(expiresAt).toISOString(),
  };
}

describe("control relay", () => {
  it("executes a claimed request and records the existing control response", async () => {
    const { api, options } = setup(request("get_worker"));
    await processControlRelayRequest(api, "demo", "instance", options);
    expect(api.finishControlRequest).toHaveBeenCalledWith(
      "request",
      expect.objectContaining({
        status: 200,
        body: expect.objectContaining({
          state: "stopped",
          environment: "demo",
        }),
      }),
    );
  });

  it("does not execute expired or stopped requests", async () => {
    for (const [claim, stopped] of [
      [request("start", Date.now() - 1), false],
      [request("start"), true],
    ] as const) {
      const { api, options, supervisor } = setup(claim);
      const start = vi.spyOn(supervisor, "start");
      await processControlRelayRequest(
        api,
        "demo",
        "instance",
        options,
        () => stopped,
      );
      expect(start).not.toHaveBeenCalled();
      expect(api.finishControlRequest).toHaveBeenCalledWith(
        "request",
        expect.objectContaining({ status: 500 }),
      );
    }
  });

  it("does not replay an action if recording its result fails", async () => {
    const { api, options, supervisor } = setup(request("start"));
    const start = vi.spyOn(supervisor, "start").mockResolvedValue();
    vi.mocked(api.finishControlRequest).mockRejectedValue(
      new Error("network failure"),
    );
    await expect(
      processControlRelayRequest(api, "demo", "instance", options),
    ).rejects.toThrow("network failure");
    expect(start).toHaveBeenCalledOnce();
    expect(api.claimControlRequest).toHaveBeenCalledOnce();
  });

  it("does not process requests when another instance owns the lease", async () => {
    const { api, options, supervisor } = setup({ lease: false });
    const start = vi.spyOn(supervisor, "start");
    await expect(
      processControlRelayRequest(api, "demo", "instance", options),
    ).rejects.toThrow("Another control service");
    expect(start).not.toHaveBeenCalled();
    expect(api.finishControlRequest).not.toHaveBeenCalled();
  });

  it("waits for an in-flight claim to finish without executing it during shutdown", async () => {
    const { api, options, supervisor } = setup({ lease: true });
    const start = vi.spyOn(supervisor, "start");
    let resolveClaim: (value: Json) => void = () => {
      throw new Error("Claim was not initialized.");
    };
    vi.mocked(api.claimControlRequest).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveClaim = resolve;
        }),
    );
    const stop = startControlRelay(api, () => "demo", options);
    const stopped = stop();
    resolveClaim(request("start"));
    await stopped;
    expect(start).not.toHaveBeenCalled();
    expect(api.finishControlRequest).toHaveBeenCalledOnce();
  });
});
