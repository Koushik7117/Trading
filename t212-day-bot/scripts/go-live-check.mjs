import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botConfigSchema } from "../packages/core/dist/config.js";
import { validateGoLiveChecklist } from "../packages/core/dist/go-live.js";

const root = process.cwd();
const envPath = join(root, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

try {
  if (
    process.env.T212_ENV !== "live" ||
    process.env.T212_ALLOW_LIVE !== "true"
  ) {
    throw new Error(
      "Set T212_ENV=live and T212_ALLOW_LIVE=true deliberately before running this check.",
    );
  }

  const configPath = join(root, "config", "bot.config.json");
  const checklistPath = join(root, "config", "go-live-checklist.json");
  if (!existsSync(checklistPath)) {
    throw new Error(
      "Copy config/go-live-checklist.example.json to config/go-live-checklist.json and complete it.",
    );
  }

  const configContents = readFileSync(configPath, "utf8");
  const checklistContents = readFileSync(checklistPath, "utf8");
  const config = botConfigSchema.parse(JSON.parse(configContents));
  validateGoLiveChecklist(JSON.parse(checklistContents), config);
  const digest = createHash("sha256")
    .update(configContents)
    .update("\n")
    .update(checklistContents)
    .digest("hex");
  const runtimeDirectory = join(root, ".runtime");
  mkdirSync(runtimeDirectory, { recursive: true });
  writeFileSync(
    join(runtimeDirectory, "go-live-checklist-pass.json"),
    `${JSON.stringify(
      { version: 1, digest, checkedAt: new Date().toISOString() },
      null,
      2,
    )}\n`,
    { encoding: "utf8", mode: 0o600 },
  );

  console.log("Go-live checklist passed:");
  console.log("- demo validation spans at least 14 days (self-attested)");
  console.log("- daily loss and position caps are configured");
  console.log("- API key IP restriction is confirmed (self-attested)");
  console.log("- T212_ENV=live and T212_ALLOW_LIVE=true are set deliberately");
  console.log(`- configured live share cap: ${config.risk.maxSharesPerTrade}`);
  console.log("- Live worker startup is now authorized for this exact config.");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Go-live checklist failed: ${message}`);
  process.exitCode = 1;
}
