import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { botConfigSchema, loadBotConfig } from "./config.js";

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("bot config", () => {
  it("loads the default config and rejects unknown properties", () => {
    expect(loadBotConfig().scan.intervalMinutes).toBe(15);

    const configWithUnknownKey = {
      ...loadBotConfig(),
      accidentalOption: true,
    };
    expect(botConfigSchema.safeParse(configWithUnknownKey).success).toBe(false);
  });

  it("rejects an invalid config file at startup", () => {
    const directory = mkdtempSync(join(tmpdir(), "t212-config-"));
    temporaryDirectories.push(directory);
    const configPath = join(directory, "invalid.json");
    writeFileSync(configPath, JSON.stringify({ scan: { intervalMinutes: 0 } }));

    expect(() => loadBotConfig(configPath)).toThrow();
  });
});
