import { describe, expect, it } from "vitest";
import { loadBotConfig } from "./config.js";
import { validateGoLiveChecklist } from "./go-live.js";

const now = new Date("2026-12-16T15:00:00.000Z");
const validChecklist = {
  demoRunStartedAt: "2026-12-01T15:00:00.000Z",
  demoRunCompletedAt: "2026-12-15T15:00:00.000Z",
  liveTradingStartedAt: null,
  apiKeyRestrictedToMyIp: true,
  liveSwitchDeliberatelyEnabled: true,
};

describe("go-live checklist", () => {
  it("accepts a completed 14-day demo run with safe config values", () => {
    expect(
      validateGoLiveChecklist(validChecklist, loadBotConfig(), now),
    ).toEqual(validChecklist);
  });

  it("rejects a short demo run and a first-week share cap above two", () => {
    expect(() =>
      validateGoLiveChecklist(
        {
          ...validChecklist,
          demoRunStartedAt: "2026-12-02T15:00:00.000Z",
        },
        loadBotConfig(),
        now,
      ),
    ).toThrow(/at least 14 days/);

    expect(() =>
      validateGoLiveChecklist(
        validChecklist,
        {
          ...loadBotConfig(),
          risk: { ...loadBotConfig().risk, maxSharesPerTrade: 3 },
        },
        now,
      ),
    ).toThrow(/seven days/);
  });

  it("allows a larger cap after the recorded first live week", () => {
    expect(() =>
      validateGoLiveChecklist(
        {
          ...validChecklist,
          liveTradingStartedAt: "2026-12-16T15:00:00.000Z",
        },
        {
          ...loadBotConfig(),
          risk: { ...loadBotConfig().risk, maxSharesPerTrade: 3 },
        },
        new Date("2026-12-25T15:00:00.000Z"),
      ),
    ).not.toThrow();
  });
});
