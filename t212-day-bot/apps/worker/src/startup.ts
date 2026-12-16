import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createLogger, getTradingEnvironment, loadBotConfig } from "@t212/core";
import {
  validateGoLiveChecklist,
  type BotConfig,
  type TradingEnvironment,
} from "@t212/core";

const logger = createLogger();

export interface StartupState {
  config: BotConfig;
  environment: TradingEnvironment;
}

export function validateStartup(
  environment: NodeJS.ProcessEnv = process.env,
  configPath?: string,
): StartupState {
  const config = loadBotConfig(configPath);
  if (config.notify.channels.includes("telegram")) {
    throw new Error(
      "Telegram notifications are not enabled. Remove 'telegram' from notify.channels until Telegram is configured.",
    );
  }
  const tradingEnvironment = getTradingEnvironment(environment);
  if (tradingEnvironment === "live") {
    verifyGoLiveChecklist(config, environment);
  }
  logger.info(
    { environment: tradingEnvironment },
    "Worker startup checks passed",
  );
  return { config, environment: tradingEnvironment };
}

function verifyGoLiveChecklist(
  config: BotConfig,
  environment: NodeJS.ProcessEnv,
): void {
  const projectRoot = fileURLToPath(new URL("../../../", import.meta.url));
  const configPath = join(projectRoot, "config", "bot.config.json");
  const checklistPath = join(projectRoot, "config", "go-live-checklist.json");
  const passPath = join(projectRoot, ".runtime", "go-live-checklist-pass.json");
  if (!existsSync(checklistPath) || !existsSync(passPath)) {
    throw new Error(
      "Live startup is blocked until npm run go-live:check passes.",
    );
  }
  if (
    environment.T212_ENV !== "live" ||
    environment.T212_ALLOW_LIVE !== "true"
  ) {
    throw new Error(
      "The go-live checklist requires T212_ENV=live and T212_ALLOW_LIVE=true.",
    );
  }

  const configContents = readFileSync(configPath, "utf8");
  const checklistContents = readFileSync(checklistPath, "utf8");
  validateGoLiveChecklist(JSON.parse(checklistContents), config);
  const digest = createHash("sha256")
    .update(configContents)
    .update("\n")
    .update(checklistContents)
    .digest("hex");
  const pass: unknown = JSON.parse(readFileSync(passPath, "utf8"));
  if (
    typeof pass !== "object" ||
    pass === null ||
    !("version" in pass) ||
    pass.version !== 1 ||
    !("digest" in pass) ||
    pass.digest !== digest
  ) {
    throw new Error(
      "The go-live checklist pass is missing or stale. Run npm run go-live:check again.",
    );
  }
}
