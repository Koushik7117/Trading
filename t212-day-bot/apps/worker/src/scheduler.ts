import cron, { type ScheduledTask } from "node-cron";
import { createLogger, type BotConfig } from "@t212/core";
import type {
  CandidatePipeline,
  PipelineResult,
} from "./candidate-pipeline.js";

const logger = createLogger();

export class CycleScheduler {
  #task: ScheduledTask | undefined;
  #running = false;
  #maintenanceRunning = false;
  #scanCycleRunning = false;
  #lastRunMinute: string | undefined;

  constructor(
    readonly pipeline: Pick<CandidatePipeline, "runCycle">,
    readonly config: BotConfig,
    readonly hooks: {
      maintenance?: () => Promise<void>;
      onCycle?: (result: PipelineResult) => Promise<void>;
    } = {},
  ) {}

  start(): void {
    if (this.#task !== undefined) {
      throw new Error("The scan scheduler is already running.");
    }

    this.#task = cron.schedule(
      "* * * * *",
      () => {
        void this.#runMinute().catch((error: unknown) => {
          logger.error(
            { error: error instanceof Error ? error.message : String(error) },
            "Scheduled worker task failed",
          );
        });
      },
      { timezone: this.config.scan.tradingWindow.timeZone },
    );
    void this.#runMinute(new Date(), true).catch((error: unknown) => {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Initial worker task failed",
      );
    });
    logger.info(
      {
        intervalMinutes: this.config.scan.intervalMinutes,
        start: this.config.scan.tradingWindow.start,
        end: this.config.scan.tradingWindow.end,
        timeZone: this.config.scan.tradingWindow.timeZone,
      },
      "Candidate scan scheduler started",
    );
  }

  get busy(): boolean {
    return this.#maintenanceRunning || this.#scanCycleRunning;
  }

  stop(): void {
    this.#task?.stop();
    this.#task = undefined;
  }

  async tick(date = new Date()): Promise<PipelineResult | null> {
    const nowNewYork = formatNewYorkTime(date);
    if (!isScheduledMinute(nowNewYork, this.config)) {
      return null;
    }
    if (this.#lastRunMinute === nowNewYork) {
      return null;
    }
    if (this.#running) {
      logger.warn({ nowNewYork }, "Overlapping scan cycle prevented");
      return null;
    }

    this.#running = true;
    this.#lastRunMinute = nowNewYork;
    try {
      return await this.pipeline.runCycle(nowNewYork);
    } finally {
      this.#running = false;
    }
  }

  async runImmediately(date = new Date()): Promise<PipelineResult | null> {
    const nowNewYork = formatNewYorkTime(date);
    if (!isWithinTradingWindow(nowNewYork, this.config)) {
      return null;
    }
    if (this.#lastRunMinute === nowNewYork) {
      return null;
    }
    if (this.#running) {
      logger.warn({ nowNewYork }, "Overlapping scan cycle prevented");
      return null;
    }

    this.#running = true;
    this.#lastRunMinute = nowNewYork;
    try {
      return await this.pipeline.runCycle(nowNewYork);
    } finally {
      this.#running = false;
    }
  }

  async #runMinute(date = new Date(), startup = false): Promise<void> {
    if (this.#maintenanceRunning) {
      logger.warn(
        "Scheduled maintenance skipped while another maintenance cycle is running",
      );
      return;
    }
    this.#maintenanceRunning = true;
    try {
      await this.hooks.maintenance?.();
    } finally {
      this.#maintenanceRunning = false;
    }

    const nowNewYork = formatNewYorkTime(date);
    if (
      !(startup
        ? isWithinTradingWindow(nowNewYork, this.config)
        : isScheduledMinute(nowNewYork, this.config))
    ) {
      return;
    }
    if (this.#scanCycleRunning) {
      logger.warn(
        { nowNewYork },
        "Scheduled scan skipped while another scan is running",
      );
      return;
    }
    this.#scanCycleRunning = true;
    try {
      const result = startup
        ? await this.runImmediately(date)
        : await this.tick(date);
      if (result !== null) {
        await this.hooks.onCycle?.(result);
      }
    } finally {
      this.#scanCycleRunning = false;
    }
  }
}

export function isWithinTradingWindow(
  nowNewYork: string,
  config: BotConfig,
): boolean {
  const date = nowNewYork.slice(0, 10);
  const time = nowNewYork.slice(11, 16);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return false;
  }
  const toMinutes = (hhmm: string): number => {
    const [hour, minute] = hhmm.split(":").map(Number);
    return (hour ?? 0) * 60 + (minute ?? 0);
  };
  const minute = toMinutes(time);
  return (
    minute >= toMinutes(config.scan.tradingWindow.start) &&
    minute <= toMinutes(config.scan.tradingWindow.end)
  );
}

export function isScheduledMinute(
  nowNewYork: string,
  config: BotConfig,
): boolean {
  const date = nowNewYork.slice(0, 10);
  const time = nowNewYork.slice(11, 16);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) {
    return false;
  }
  const toMinutes = (hhmm: string): number => {
    const [hour, minute] = hhmm.split(":").map(Number);
    return (hour ?? 0) * 60 + (minute ?? 0);
  };
  const minute = toMinutes(time);
  const start = toMinutes(config.scan.tradingWindow.start);
  const end = toMinutes(config.scan.tradingWindow.end);
  return (
    minute >= start &&
    minute <= end &&
    (minute - start) % config.scan.intervalMinutes === 0
  );
}

export function formatNewYorkTime(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}`;
}
