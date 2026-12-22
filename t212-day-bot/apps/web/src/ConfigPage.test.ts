import { describe, expect, it } from "vitest";
import { formatLogLine } from "./ConfigPage.js";

describe("worker log formatting", () => {
  it("shows candidate context and the nested error message", () => {
    const line = JSON.stringify({
      time: Date.parse("2026-12-22T16:02:20Z"),
      level: 50,
      msg: "Candidate processing step failed",
      ticker: "NVDA",
      setup: "orb",
      stage: "entry",
      err: { type: "PythonToolError", message: "entry exceeded its timeout" },
    });

    expect(formatLogLine(line)).toContain(
      "ERROR Candidate processing step failed [ticker=NVDA, setup=orb, stage=entry]: entry exceeded its timeout",
    );
  });

  it("preserves existing error messages and non-JSON output", () => {
    const line = JSON.stringify({
      time: Date.parse("2026-12-22T16:02:20Z"),
      level: 50,
      msg: "Execution cycle failed",
      error: "Request failed",
    });
    expect(formatLogLine(line)).toContain("Execution cycle failed: Request failed");
    expect(formatLogLine("plain worker output")).toBe("plain worker output");
  });
});
