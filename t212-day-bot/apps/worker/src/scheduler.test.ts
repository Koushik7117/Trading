import { describe, expect, it, vi } from "vitest";
import { loadBotConfig } from "@t212/core";
import type { PipelineResult } from "./candidate-pipeline.js";
import {
  CycleScheduler,
  isScheduledMinute,
  isWithinTradingWindow,
} from "./scheduler.js";

const config = loadBotConfig();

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

    expect(
      isWithinTradingWindow("2026-10-19 09:52", config),
    ).toBe(true);
    await expect(
      scheduler.runImmediately(
        new Date("2026-10-19T13:52:00.000Z"),
      ),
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
});
