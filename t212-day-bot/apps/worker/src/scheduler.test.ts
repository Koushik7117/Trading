import { afterEach, describe, expect, it, vi } from "vitest";
import { loadBotConfig } from "@t212/core";
import type { PipelineResult } from "./candidate-pipeline.js";
import {
  CycleScheduler,
  isScheduledMinute,
  isWithinTradingWindow,
} from "./scheduler.js";

const cronMock = vi.hoisted(() => ({
  callback: undefined as (() => void) | undefined,
  stop: vi.fn(),
}));

const loggerMock = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock("@t212/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t212/core")>()),
  createLogger: () => loggerMock,
}));

vi.mock("node-cron", () => ({
  default: {
    schedule: (_expression: string, callback: () => void) => {
      cronMock.callback = callback;
      return { stop: cronMock.stop };
    },
  },
}));

const config = loadBotConfig();

afterEach(() => {
  vi.useRealTimers();
  cronMock.callback = undefined;
  cronMock.stop.mockClear();
  vi.clearAllMocks();
});

describe("scan scheduler", () => {
  it("runs immediately when started inside the trading window", async () => {
    const runCycle = vi.fn(async () => ({
      date: "2026-10-19",
      scanned: ["AAPL"],
      candidates: [],
      skipped: [],
      gated: null,
    }));
    const scheduler = new CycleScheduler({ runCycle }, config);

    expect(isWithinTradingWindow("2026-10-19 09:52", config)).toBe(true);
    await expect(
      scheduler.runImmediately(new Date("2026-10-19T13:52:00.000Z")),
    ).resolves.toMatchObject({ date: "2026-10-19" });
    expect(runCycle).toHaveBeenCalledWith("2026-10-19 09:52");
  });

  it("anchors interval minutes to the configured New York start", () => {
    expect(isScheduledMinute("2026-10-19 09:45", config)).toBe(true);
    expect(isScheduledMinute("2026-10-19 10:00", config)).toBe(true);
    expect(isScheduledMinute("2026-10-19 09:50", config)).toBe(false);
    expect(isScheduledMinute("2026-10-19 15:31", config)).toBe(false);
  });

  it("does not start an overlapping due cycle", async () => {
    let finish!: (result: PipelineResult) => void;
    const pending = new Promise<PipelineResult>((resolve) => {
      finish = resolve;
    });
    const runCycle = vi.fn(() => pending);
    const scheduler = new CycleScheduler({ runCycle }, config);

    const first = scheduler.tick(new Date("2026-10-19T14:15:00.000Z"));
    const overlapping = await scheduler.tick(
      new Date("2026-10-19T14:30:00.000Z"),
    );

    expect(overlapping).toBeNull();
    expect(runCycle).toHaveBeenCalledTimes(1);
    finish({
      date: "2026-10-19",
      scanned: [],
      candidates: [],
      skipped: [],
      gated: null,
    });
    await expect(first).resolves.toMatchObject({ date: "2026-10-19" });
  });

  it("runs maintenance during a long scan but skips overlapping due scans", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T14:00:30.000Z"));
    let finish!: (result: PipelineResult) => void;
    const pending = new Promise<PipelineResult>((resolve) => {
      finish = resolve;
    });
    const runCycle = vi.fn(() => pending);
    const maintenance = vi.fn(async () => {});
    let finishProcessing!: () => void;
    const processing = new Promise<void>((resolve) => {
      finishProcessing = resolve;
    });
    const onCycle = vi.fn(() => processing);
    const scheduler = new CycleScheduler({ runCycle }, config, {
      maintenance,
      onCycle,
    });

    scheduler.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runCycle).toHaveBeenCalledTimes(1);
    expect(scheduler.busy).toBe(true);

    vi.setSystemTime(new Date("2026-10-19T14:01:00.000Z"));
    cronMock.callback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(maintenance).toHaveBeenCalledTimes(2);
    expect(runCycle).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).not.toHaveBeenCalled();

    vi.setSystemTime(new Date("2026-10-19T14:15:00.000Z"));
    cronMock.callback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(maintenance).toHaveBeenCalledTimes(3);
    expect(runCycle).toHaveBeenCalledTimes(1);
    expect(loggerMock.warn).toHaveBeenCalledWith(
      { nowNewYork: "2026-10-19 10:15" },
      "Scheduled scan skipped while another scan is running",
    );

    finish({
      date: "2026-10-19",
      scanned: [],
      candidates: [],
      skipped: [],
      gated: null,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(onCycle).toHaveBeenCalledTimes(1);
    expect(scheduler.busy).toBe(true);

    vi.setSystemTime(new Date("2026-10-19T14:30:00.000Z"));
    cronMock.callback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(maintenance).toHaveBeenCalledTimes(4);
    expect(runCycle).toHaveBeenCalledTimes(1);

    finishProcessing();
    await vi.advanceTimersByTimeAsync(0);
    expect(scheduler.busy).toBe(false);

    vi.setSystemTime(new Date("2026-10-19T14:45:00.000Z"));
    cronMock.callback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(runCycle).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });

  it("does not overlap maintenance and resumes it after completion", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T14:01:00.000Z"));
    let finish!: () => void;
    const maintenance = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      )
      .mockResolvedValue(undefined);
    const runCycle = vi.fn(async () => ({
      date: "2026-10-19",
      scanned: [],
      candidates: [],
      skipped: [],
      gated: null,
    }));
    const scheduler = new CycleScheduler({ runCycle }, config, { maintenance });

    scheduler.start();
    expect(scheduler.busy).toBe(true);
    vi.setSystemTime(new Date("2026-10-19T14:02:00.000Z"));
    cronMock.callback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(maintenance).toHaveBeenCalledTimes(1);

    finish();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date("2026-10-19T14:03:00.000Z"));
    cronMock.callback?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(maintenance).toHaveBeenCalledTimes(2);
    scheduler.stop();
  });
});
