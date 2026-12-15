import { describe, expect, it } from "vitest";
import { getTradingEnvironment } from "./environment.js";

describe("trading environment", () => {
  it("defaults to demo", () => {
    expect(getTradingEnvironment({})).toBe("demo");
  });

  it("refuses live mode unless explicitly enabled", () => {
    expect(() =>
      getTradingEnvironment({ T212_ENV: "live", T212_ALLOW_LIVE: "false" }),
    ).toThrow(/T212_ALLOW_LIVE=true/);
    expect(
      getTradingEnvironment({ T212_ENV: "live", T212_ALLOW_LIVE: "true" }),
    ).toBe("live");
  });

  it("rejects unsupported environment values", () => {
    expect(() => getTradingEnvironment({ T212_ENV: "staging" })).toThrow(
      /T212_ENV/,
    );
  });
});
