import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadBotConfig } from "@t212/core";
import { CandidatePipeline } from "./candidate-pipeline.js";
import { PackBridge } from "./pack-bridge.js";
import type { MarketClock } from "./pack-schemas.js";

const fixturePath = resolve(
  process.cwd(),
  "apps",
  "worker",
  "fixtures",
  "offline-state.json",
);

const openFixtureClock: MarketClock = {
  now_new_york: "2026-10-19 10:15",
  date: "2026-10-19",
  calendar_known: true,
  open: true,
  closes: "16:00",
  reason: "regular session",
};

class FixtureClockBridge extends PackBridge {
  constructor(readonly clockPromise: Promise<MarketClock>) {
    super();
  }

  override marketClock(): Promise<MarketClock> {
    return this.clockPromise;
  }
}

function stateFile(change: (state: Record<string, unknown>) => void): {
  directory: string;
  path: string;
} {
  const directory = mkdtempSync(join(tmpdir(), "t212-pipeline-test-"));
  const path = join(directory, "state.json");
  const state = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<
    string,
    unknown
  >;
  change(state);
  writeFileSync(path, JSON.stringify(state), "utf8");
  return { directory, path };
}

describe("candidate pipeline", () => {
  it("scans injected movers without changing the saved watchlist", async () => {
    const fixture = stateFile((state) => {
      state.watchlist = [];
    });
    const runtimeDirectory = mkdtempSync(join(tmpdir(), "t212-movers-test-"));
    try {
      const config = loadBotConfig();
      config.marketMovers.enabled = true;
      const pipeline = new CandidatePipeline({
        config,
        environment: "demo",
        offlineStatePath: fixture.path,
        runtimeDirectory,
        movers: {
          gainers: async () => [
            {
              ticker: "TSLA",
              price: 364,
              changePct: 8,
              volume: 100_000,
              updatedAt: Date.now(),
            },
          ],
        },
      });
      const result = await pipeline.runCycle();
      expect(result.scanned).toEqual(["TSLA"]);
      expect(result.candidates[0]).toMatchObject({
        ticker: "TSLA",
        candidateSource: "market_mover",
      });
      expect(JSON.parse(readFileSync(fixture.path, "utf8")).watchlist).toEqual(
        [],
      );
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it("turns the saved TSLA fixture into a risk-approved GBP-converted candidate", async () => {
    const runtimeDirectory = mkdtempSync(
      join(tmpdir(), "t212-pipeline-runtime-"),
    );
    try {
      const pipeline = new CandidatePipeline({
        config: loadBotConfig(),
        environment: "demo",
        offlineStatePath: fixturePath,
        runtimeDirectory,
      });
      const result = await pipeline.runCycle();

      expect(result.gated).toBeNull();
      expect(result.scanned).toEqual(["TSLA"]);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        ticker: "TSLA",
        setup: "orb",
        entryPrice: 364.18,
        stopPrice: 358.32,
        targetPrice: 375.9,
        quantity: 1,
        maxLossUsd: 5.86,
        gbpUsdRate: 1.3,
        dataSource: "offline-fixture",
      });
      expect(result.candidates[0]?.maxLossGbp).toBeCloseTo(5.86 / 1.3);

      const repeated = await pipeline.runCycle();
      expect(repeated.candidates).toEqual([]);
      expect(repeated.skipped).toContainEqual(
        expect.objectContaining({
          ticker: "TSLA",
          stage: "dedupe",
        }),
      );
    } finally {
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  }, 30_000);

  it.each([
    [
      "kill switch",
      (state: Record<string, unknown>) => {
        state.killSwitch = true;
      },
    ],
    [
      "halted day",
      (state: Record<string, unknown>) => {
        state.dayState = {
          halted: true,
          realised_pnl_gbp: 0,
          unrealised_pnl_gbp: 0,
        };
      },
    ],
    [
      "soft-loss threshold",
      (state: Record<string, unknown>) => {
        state.dayState = {
          halted: false,
          realised_pnl_gbp: -35,
          unrealised_pnl_gbp: 0,
        };
      },
    ],
    [
      "daily trade limit",
      (state: Record<string, unknown>) => {
        state.entryOrdersToday = 3;
      },
    ],
  ])("gates the cycle when the %s is active", async (_name, update) => {
    const fixture = stateFile(update);
    try {
      const pipeline = new CandidatePipeline({
        config: loadBotConfig(),
        environment: "demo",
        offlineStatePath: fixture.path,
        pack: new FixtureClockBridge(Promise.resolve(openFixtureClock)),
      });
      const result = await pipeline.runCycle();

      expect(result.gated).toMatch(
        /kill switch|halted|soft-loss|daily entry limit/i,
      );
      expect(result.scanned).toEqual([]);
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("skips a watchlist ticker missing from the US instrument map", async () => {
    const fixture = stateFile((state) => {
      state.watchlist = ["AAPL"];
      state.instrumentTickers = ["TSLA_US_EQ"];
    });
    const runtimeDirectory = mkdtempSync(
      join(tmpdir(), "t212-pipeline-runtime-"),
    );
    try {
      const pipeline = new CandidatePipeline({
        config: loadBotConfig(),
        environment: "demo",
        offlineStatePath: fixture.path,
        runtimeDirectory,
        pack: new FixtureClockBridge(Promise.resolve(openFixtureClock)),
      });
      const result = await pipeline.runCycle();

      expect(result.scanned).toEqual([]);
      expect(result.skipped).toContainEqual(
        expect.objectContaining({
          ticker: "AAPL",
          stage: "ticker-map",
        }),
      );
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
      rmSync(runtimeDirectory, { recursive: true, force: true });
    }
  });

  it("honors the actual early-close time", async () => {
    const fixture = stateFile(() => {});
    const earlyCloseClock: MarketClock = {
      now_new_york: "2026-11-27 13:15",
      date: "2026-11-27",
      calendar_known: true,
      open: false,
      closes: "13:00",
      early_close: "day after Thanksgiving",
      reason: "after the close",
    };
    try {
      const pipeline = new CandidatePipeline({
        config: loadBotConfig(),
        environment: "demo",
        offlineStatePath: fixture.path,
        pack: new FixtureClockBridge(Promise.resolve(earlyCloseClock)),
      });
      const result = await pipeline.runCycle("2026-11-27 13:15");

      expect(result.gated).toBe("NYSE is closed: after the close.");
    } finally {
      rmSync(fixture.directory, { recursive: true, force: true });
    }
  });

  it("rejects a second cycle while the first is still checking its market clock", async () => {
    let release!: (clock: MarketClock) => void;
    const pendingClock = new Promise<MarketClock>((resolveClock) => {
      release = resolveClock;
    });
    const pipeline = new CandidatePipeline({
      config: loadBotConfig(),
      environment: "demo",
      offlineStatePath: fixturePath,
      pack: new FixtureClockBridge(pendingClock),
    });

    const first = pipeline.runCycle();
    const overlapping = await pipeline.runCycle();

    expect(overlapping.gated).toBe("A scan cycle is already running.");
    release({
      ...openFixtureClock,
      calendar_known: false,
      open: false,
      reason: "unknown calendar",
    });
    await expect(first).resolves.toMatchObject({
      gated: "The NYSE calendar is unknown for this date; failing closed.",
    });
  });
});
