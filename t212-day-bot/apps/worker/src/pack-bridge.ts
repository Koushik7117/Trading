import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BotConfig } from "@t212/core";
import type { z } from "zod";
import {
  budgetOrdersFileSchema,
  budgetResultSchema,
  entryFileSchema,
  entryResultSchema,
  exitPlanSchema,
  marketClockSchema,
  newsResultSchema,
  quoteResultSchema,
  riskResultSchema,
  scannerResultSchema,
  timeMachineResultSchema,
  type BudgetOrdersFile,
  type BudgetResult,
  type EntryFile,
  type EntryResult,
  type ExitPlan,
  type MarketClock,
  type NewsResult,
  type QuoteResult,
  type RiskResult,
  type ScannerResult,
  type TimeMachineResult,
} from "./pack-schemas.js";
import { PythonToolRunner } from "./python-runner.js";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const defaultPackRoot = resolve(repoRoot, "vendor", "day-trader-skill");
type PackScriptName =
  | "alerts"
  | "budget"
  | "entry"
  | "exit"
  | "news"
  | "risk"
  | "scanner"
  | "timeMachine";

export interface PackOfflineFixtures {
  scannerOrb: string;
  scannerDaily: string;
  newsDirectory: string;
  entryChart: string;
  timeMachineChart: string;
  alertQuoteDirectory: string;
}

export function getPackOfflineFixtures(
  packRoot = defaultPackRoot,
): PackOfflineFixtures {
  const fixtures = resolve(packRoot, "tests", "fixtures");
  return {
    scannerOrb: resolve(
      fixtures,
      "trader-scanner",
      "wall5m-2026-10-19.json.gz",
    ),
    scannerDaily: resolve(
      fixtures,
      "trader-scanner",
      "daily-spark-2026-10-19.json",
    ),
    newsDirectory: resolve(fixtures, "trader-news"),
    entryChart: resolve(fixtures, "trader-entry", "TSLA-2026-10-19-5m.json"),
    timeMachineChart: resolve(
      fixtures,
      "trader-timemachine",
      "TSLA-60d5m.json.gz",
    ),
    alertQuoteDirectory: resolve(fixtures, "trader-alerts"),
  };
}

export class PackFileError extends Error {
  constructor(
    message: string,
    readonly path: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PackFileError";
  }
}

export function readPackFile<T>(path: string, schema: z.ZodType<T>): T {
  let contents: string;
  try {
    contents = readFileSync(path, "utf8");
  } catch (cause) {
    throw new PackFileError(`Could not read pack output file ${path}.`, path, {
      cause,
    });
  }

  let value: unknown;
  try {
    value = JSON.parse(contents) as unknown;
  } catch (cause) {
    throw new PackFileError(
      `Pack output file ${path} is not valid JSON.`,
      path,
      {
        cause,
      },
    );
  }

  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw new PackFileError(
      `Pack output file ${path} did not match its expected schema: ${parsed.error.message}`,
      path,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

export class PackBridge {
  readonly #scripts: Record<PackScriptName, string>;

  constructor(
    readonly runner = new PythonToolRunner(),
    readonly packRoot = defaultPackRoot,
  ) {
    this.#scripts = {
      alerts: resolve(packRoot, "trader-alerts", "alerts.py"),
      budget: resolve(packRoot, "trader-budget", "size.py"),
      entry: resolve(packRoot, "trader-entry", "entry.py"),
      exit: resolve(packRoot, "trader-exit", "exit.py"),
      news: resolve(packRoot, "trader-news", "news.py"),
      risk: resolve(packRoot, "trader-risk", "check.py"),
      scanner: resolve(packRoot, "trader-scanner", "scan.py"),
      timeMachine: resolve(packRoot, "trader-timemachine", "timemachine.py"),
    };
  }

  get offlineFixtures(): PackOfflineFixtures {
    return getPackOfflineFixtures(this.packRoot);
  }

  marketClock(nowNewYork: string, cwd: string): Promise<MarketClock> {
    return this.#runJson(
      "alerts",
      ["clock", "--now", nowNewYork, "--json"],
      cwd,
      marketClockSchema,
      { allowedExitCodes: [0, 1] },
    );
  }

  scan(
    mode: "orb" | "daily",
    tickers: readonly string[],
    nowNewYork: string,
    cwd: string,
    configPath: string,
    offline?: string,
  ): Promise<ScannerResult> {
    const args = [
      mode,
      "--symbols",
      tickers.join(","),
      "--now",
      nowNewYork,
      "--json",
      "--no-write",
      "--pause",
      "0",
    ];
    if (mode === "orb") {
      args.push("--config", configPath);
    }
    if (offline !== undefined) {
      args.push("--offline", offline);
    }
    return this.#runJson("scanner", args, cwd, scannerResultSchema, {
      allowedExitCodes: [0, 1],
    });
  }

  news(
    tickers: readonly string[],
    nowNewYork: string,
    cwd: string,
    statePath: string,
    offlineDirectory?: string,
    userAgent = process.env.SEC_USER_AGENT,
  ): Promise<NewsResult> {
    const args = [
      "--tickers",
      ...tickers,
      "--now",
      nowNewYork,
      "--state",
      statePath,
      "--no-moves",
      "--json",
    ];
    if (offlineDirectory !== undefined) {
      args.push("--offline", offlineDirectory, "--no-sec", "--dry-run");
    } else if (userAgent !== undefined && userAgent.trim() !== "") {
      args.push("--user-agent", userAgent);
    }
    return this.#runJson("news", args, cwd, newsResultSchema, {
      allowedExitCodes: [0, 1],
    });
  }

  quote(
    symbols: readonly string[],
    nowNewYork: string,
    cwd: string,
    offlineDirectory?: string,
  ): Promise<QuoteResult> {
    const args = [
      "quote",
      ...symbols,
      "--now",
      nowNewYork,
      "--source",
      "yahoo",
      "--json",
    ];
    if (offlineDirectory !== undefined) {
      args.push("--offline", offlineDirectory);
    }
    return this.#runJson("alerts", args, cwd, quoteResultSchema, {
      allowedExitCodes: [0, 1],
    });
  }

  entry(
    ticker: string,
    setup: "orb" | "level",
    nowNewYork: string,
    cwd: string,
    configPath: string,
    outputPath: string,
    offline?: string,
    level?: number,
  ): Promise<EntryResult> {
    const args = [
      "check",
      ticker,
      "--setup",
      setup,
      "--interval",
      "5m",
      "--now",
      nowNewYork,
      "--config",
      configPath,
      "--write",
      outputPath,
      "--json",
    ];
    if (level !== undefined) {
      args.push("--level", String(level));
    }
    if (offline !== undefined) {
      args.push("--offline", offline);
    }
    return this.#runJson("entry", args, cwd, entryResultSchema, {
      allowedExitCodes: [0, 1],
    });
  }

  exitPlan(
    entryPath: string,
    nowNewYork: string,
    flatBy: string,
    cwd: string,
    configPath: string,
    outputPath: string,
  ): Promise<ExitPlan> {
    return this.#runJson(
      "exit",
      [
        "plan",
        "--from",
        entryPath,
        "--now",
        nowNewYork,
        "--flat-by",
        flatBy,
        "--config",
        configPath,
        "--write",
        outputPath,
        "--json",
      ],
      cwd,
      exitPlanSchema,
    );
  }

  timeMachine(
    planPath: string,
    nowNewYork: string,
    flatBy: string,
    cwd: string,
    outputPath: string,
    offline?: string,
  ): Promise<TimeMachineResult> {
    const args = [
      "run",
      "--plan",
      planPath,
      "--now",
      nowNewYork,
      "--until",
      flatBy,
      "--write",
      outputPath,
      "--json",
    ];
    if (offline !== undefined) {
      args.push("--offline", offline);
    }
    return this.#runJson("timeMachine", args, cwd, timeMachineResultSchema);
  }

  budget(
    planPath: string,
    configPath: string,
    portfolioPath: string,
    pricesPath: string,
    nowNewYork: string,
    entryType: BotConfig["order"]["entryType"],
    cwd: string,
    outputPath: string,
  ): Promise<BudgetResult> {
    const args = [
      "--plan",
      planPath,
      "--config",
      configPath,
      "--portfolio",
      portfolioPath,
      "--prices",
      pricesPath,
      "--now",
      nowNewYork,
      "--write",
      outputPath,
      "--json",
    ];
    if (entryType === "limit") {
      args.push("--limit");
    }
    return this.#runJson("budget", args, cwd, budgetResultSchema, {
      allowedExitCodes: [0, 1],
    });
  }

  risk(
    ordersPath: string,
    configPath: string,
    portfolioPath: string,
    pricesPath: string,
    statePath: string,
    outputPath: string,
    nowNewYork: string,
    cwd: string,
  ): Promise<RiskResult> {
    return this.#runJson(
      "risk",
      [
        "--orders",
        ordersPath,
        "--config",
        configPath,
        "--portfolio",
        portfolioPath,
        "--prices",
        pricesPath,
        "--state",
        statePath,
        "--out",
        outputPath,
        "--now",
        nowNewYork,
        "--json",
      ],
      cwd,
      riskResultSchema,
      { allowedExitCodes: [0, 1] },
    );
  }

  async #runJson<T>(
    scriptName: PackScriptName,
    args: readonly string[],
    cwd: string,
    schema: z.ZodType<T>,
    options: { allowedExitCodes: readonly number[] } = {
      allowedExitCodes: [0],
    },
  ): Promise<T> {
    const result = await this.runner.executeJson(
      this.#scripts[scriptName],
      args,
      cwd,
      schema,
      options,
    );
    return result.data;
  }
}

export function readEntryFile(path: string): EntryFile {
  return readPackFile(path, entryFileSchema);
}

export function readBudgetOrdersFile(path: string): BudgetOrdersFile {
  return readPackFile(path, budgetOrdersFileSchema);
}
