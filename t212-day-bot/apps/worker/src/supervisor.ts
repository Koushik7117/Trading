import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type WorkerState = "stopped" | "starting" | "running" | "stopping";

export interface WorkerStatus {
  state: WorkerState;
  /** False when a worker is running that this service did not start. */
  managed: boolean;
  pid: number | null;
  startedAt: string | null;
  lastError: string | null;
  configStale: boolean;
  logs: string[];
}

export interface SupervisorOptions {
  spawnWorker: () => ChildProcess;
  isExternalRunning: () => Promise<boolean>;
  configRevision: () => string;
  stopTimeoutMs: () => number;
}

export class WorkerConflictError extends Error {}

const MAX_LOG_LINES = 200;

export class WorkerSupervisor {
  #child: ChildProcess | undefined;
  #state: WorkerState = "stopped";
  #startedAt: string | null = null;
  #startRevision: string | null = null;
  #lastError: string | null = null;
  #exited: Promise<void> = Promise.resolve();
  #logs: string[] = [];

  constructor(readonly options: SupervisorOptions) {}

  async status(): Promise<WorkerStatus> {
    const external =
      this.#state === "stopped" && (await this.options.isExternalRunning());
    return {
      state: external ? "running" : this.#state,
      managed: !external,
      pid: this.#child?.pid ?? null,
      startedAt: this.#startedAt,
      lastError: external ? null : this.#lastError,
      configStale:
        this.#startRevision !== null &&
        this.#startRevision !== this.#currentRevision(),
      logs: [...this.#logs],
    };
  }

  async start(): Promise<void> {
    if (this.#state !== "stopped") {
      throw new WorkerConflictError(`The worker is already ${this.#state}.`);
    }
    this.#state = "starting";
    try {
      if (await this.options.isExternalRunning()) {
        throw new WorkerConflictError(
          "A worker started outside the dashboard is running. Stop it first.",
        );
      }
      this.#launch();
    } catch (error) {
      this.#state = "stopped";
      throw error;
    }
  }

  async stop(): Promise<void> {
    const child = this.#child;
    if (child === undefined) {
      if (await this.options.isExternalRunning()) {
        throw new WorkerConflictError(
          "This worker was started outside the dashboard. Stop it in its own terminal.",
        );
      }
      return;
    }
    if (this.#state !== "stopping") {
      this.#state = "stopping";
      if (child.connected) {
        child.send({ type: "shutdown" });
      } else {
        child.kill();
      }
      const timer = setTimeout(() => {
        this.#appendLog("Worker did not stop in time and was terminated.");
        child.kill("SIGKILL");
      }, this.options.stopTimeoutMs());
      void this.#exited.then(() => clearTimeout(timer));
    }
    await this.#exited;
  }

  async restart(): Promise<void> {
    await this.stop();
    await this.start();
  }

  #launch(): void {
    this.#logs = [];
    this.#lastError = null;
    this.#startRevision = this.#currentRevision();
    this.#startedAt = new Date().toISOString();
    const child = this.options.spawnWorker();
    this.#child = child;
    let errorLine: string | null = null;

    for (const [stream, isError] of [
      [child.stdout, false],
      [child.stderr, true],
    ] as const) {
      if (stream !== null) {
        createInterface({ input: stream }).on("line", (line) => {
          this.#appendLog(line);
          if (isError && errorLine === null && /error/i.test(line)) {
            errorLine = line.trim();
          }
        });
      }
    }

    child.on("message", (message: { type?: string }) => {
      if (message?.type === "ready" && this.#state === "starting") {
        this.#state = "running";
      }
    });

    this.#exited = new Promise((resolve) => {
      const finish = (failure: string | null): void => {
        if (this.#child !== child) {
          return;
        }
        this.#lastError = failure;
        this.#child = undefined;
        this.#state = "stopped";
        this.#startedAt = null;
        this.#startRevision = null;
        resolve();
      };
      child.once("error", (error) => finish(error.message));
      child.once("close", (code) => {
        finish(
          code === 0 || this.#state === "stopping"
            ? null
            : (errorLine ?? `The worker exited unexpectedly (code ${code}).`),
        );
      });
    });
  }

  #currentRevision(): string | null {
    try {
      return this.options.configRevision();
    } catch {
      return null;
    }
  }

  #appendLog(line: string): void {
    this.#logs.push(line);
    if (this.#logs.length > MAX_LOG_LINES) {
      this.#logs.shift();
    }
  }
}
