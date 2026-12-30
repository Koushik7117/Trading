import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { botConfigSchema } from "@t212/core";
import {
  ConfigConflictError,
  ConfigValidationError,
  readConfigSnapshot,
  saveConfig,
} from "./config-store.js";
import { createControlServer } from "./control-server.js";
import { purgeExpiredRecords } from "./purge.js";
import { WorkerConflictError, WorkerSupervisor } from "./supervisor.js";

const config = botConfigSchema.parse(
  JSON.parse(
    readFileSync(
      new URL("../../../config/bot.config.json", import.meta.url),
      "utf8",
    ),
  ),
);

function supervise(script: string): WorkerSupervisor {
  return new WorkerSupervisor({
    spawnWorker: () =>
      spawn(process.execPath, ["-e", script], {
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      }),
    isExternalRunning: async () => false,
    configRevision: () => "revision",
    stopTimeoutMs: () => 10_000,
  });
}

describe("worker supervisor", () => {
  it("moves through starting, running, stopping and stopped", async () => {
    const supervisor = supervise(
      `process.on("message", () => process.exit(0));
       process.send({ type: "ready" });`,
    );
    await supervisor.start();
    expect((await supervisor.status()).state).toBe("starting");
    await expect(supervisor.start()).rejects.toThrow(WorkerConflictError);
    await vi.waitFor(async () =>
      expect((await supervisor.status()).state).toBe("running"),
    );

    const stopped = supervisor.stop();
    await vi.waitFor(async () =>
      expect((await supervisor.status()).state).toBe("stopping"),
    );
    await stopped;
    expect(await supervisor.status()).toMatchObject({
      state: "stopped",
      lastError: null,
    });
  });

  it("reports why a worker crashed", async () => {
    const supervisor = supervise(
      `console.error("Error: missing credentials"); process.exit(1);`,
    );
    await supervisor.start();
    await vi.waitFor(async () =>
      expect(await supervisor.status()).toMatchObject({
        state: "stopped",
        lastError: "Error: missing credentials",
      }),
    );
  });
});

describe("config store", () => {
  let directory: string;
  let path: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), "t212-config-"));
    path = join(directory, "bot.config.json");
    writeFileSync(path, JSON.stringify(config));
  });
  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  it("saves a valid edit and rejects stale or unusable ones", () => {
    const { revision } = readConfigSnapshot(path);
    expect(() =>
      saveConfig(
        path,
        {
          ...config,
          scan: {
            ...config.scan,
            tradingWindow: {
              ...config.scan.tradingWindow,
              start: "15:00",
              end: "10:00",
            },
          },
        },
        revision,
      ),
    ).toThrow(ConfigValidationError);

    const edited = { ...config, killSwitch: { default: true } };
    expect(saveConfig(path, edited, revision).config.killSwitch.default).toBe(
      true,
    );
    expect(() => saveConfig(path, config, revision)).toThrow(
      ConfigConflictError,
    );
  });

  it("persists the dynamic stop market data age", () => {
    const { revision } = readConfigSnapshot(path);
    const edited = {
      ...config,
      dynamicStop: { ...config.dynamicStop, marketDataMaxAgeSeconds: 20 },
    };
    saveConfig(path, edited, revision);
    expect(
      readConfigSnapshot(path).config.dynamicStop.marketDataMaxAgeSeconds,
    ).toBe(20);
  });
});

describe("control server", () => {
  it("rejects requests that are not from the owner", async () => {
    const spawnWorker = vi.fn();
    const server = createControlServer({
      supervisor: new WorkerSupervisor({
        spawnWorker,
        isExternalRunning: async () => false,
        configRevision: () => "revision",
        stopTimeoutMs: () => 1,
      }),
      configPath: "unused",
      environment: () => "demo",
      authorize: async (token) => token === "owner",
      onError: () => {},
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/worker/start`;
    try {
      for (const headers of [{}, { authorization: "Bearer intruder" }]) {
        const response = await fetch(url, { method: "POST", headers });
        expect(response.status).toBe(401);
      }
      expect(spawnWorker).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});

describe("record purge", () => {
  it("sends retention only for enabled rules", async () => {
    const purge = vi.fn(async () => ({}));
    const rpc = { purgeExpiredRecords: purge };

    expect(await purgeExpiredRecords(rpc, config, "demo")).toBeNull();
    expect(purge).not.toHaveBeenCalled();

    await purgeExpiredRecords(
      rpc,
      {
        ...config,
        purge: {
          ...config.purge,
          auditLog: { enabled: true, retentionDays: 3 },
        },
      },
      "demo",
    );
    expect(purge).toHaveBeenCalledWith({
      p_environment: "demo",
      p_audit_log_days: 3,
      p_approvals_days: null,
      p_execution_intents_days: null,
      p_expired_cards_days: null,
    });
  });
});
