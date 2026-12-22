import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { botConfigSchema, type BotConfig } from "@t212/core";

export interface ConfigSnapshot {
  config: BotConfig;
  revision: string;
}

export interface ConfigIssue {
  path: string;
  message: string;
}

export class ConfigValidationError extends Error {
  constructor(readonly issues: ConfigIssue[]) {
    super("The configuration is invalid.");
  }
}

export class ConfigConflictError extends Error {
  constructor() {
    super(
      "The config file changed since you loaded it. Reload, then apply your edits again.",
    );
  }
}

export function configRevision(configPath: string): string {
  return createHash("sha256").update(readFileSync(configPath)).digest("hex");
}

export function readConfigSnapshot(configPath: string): ConfigSnapshot {
  const contents = readFileSync(configPath, "utf8");
  return {
    config: botConfigSchema.parse(JSON.parse(contents)),
    revision: createHash("sha256").update(contents).digest("hex"),
  };
}

export function saveConfig(
  configPath: string,
  input: unknown,
  expectedRevision: unknown,
): ConfigSnapshot {
  if (expectedRevision !== configRevision(configPath)) {
    throw new ConfigConflictError();
  }
  const parsed = botConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigValidationError(
      parsed.error.issues.map((issue) => ({
        path: issue.path.join("."),
        message: issue.message,
      })),
    );
  }
  const issues = startupIssues(parsed.data);
  if (issues.length > 0) {
    throw new ConfigValidationError(issues);
  }
  const temporaryPath = `${configPath}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(parsed.data, null, 2)}\n`);
  renameSync(temporaryPath, configPath);
  return readConfigSnapshot(configPath);
}

// Rules the schema allows but that would leave the worker unable to run.
function startupIssues(config: BotConfig): ConfigIssue[] {
  const issues: ConfigIssue[] = [];
  if (config.notify.channels.includes("telegram")) {
    issues.push({
      path: "notify.channels",
      message: "Telegram notifications are not enabled yet.",
    });
  }
  const { start, end } = config.scan.tradingWindow;
  if (start >= end) {
    issues.push({
      path: "scan.tradingWindow.end",
      message: "The window must end after it starts.",
    });
  }
  return issues;
}
