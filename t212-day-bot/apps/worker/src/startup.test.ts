import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { validateStartup } from "./startup.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("worker startup", () => {
  it("fails closed when the config is invalid", () => {
    const directory = mkdtempSync(join(tmpdir(), "t212-worker-config-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "invalid.json");
    writeFileSync(configPath, JSON.stringify({ scan: { intervalMinutes: 0 } }));

    expect(() => validateStartup({}, configPath)).toThrow();
  });

  it("fails closed when live mode is not explicitly enabled", () => {
    expect(() => validateStartup({ T212_ENV: "live" })).toThrow(
      /T212_ALLOW_LIVE=true/,
    );
  });

  it("requires a fresh go-live checklist pass before live startup", () => {
    expect(() =>
      validateStartup({ T212_ENV: "live", T212_ALLOW_LIVE: "true" }),
    ).toThrow(/npm run go-live:check/);
  });
});
