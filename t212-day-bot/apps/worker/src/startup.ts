import { createLogger, getTradingEnvironment, loadBotConfig } from "@t212/core";
import type { BotConfig, TradingEnvironment } from "@t212/core";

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
  logger.info(
    { environment: tradingEnvironment },
    "Worker startup checks passed",
  );
  return { config, environment: tradingEnvironment };
}
