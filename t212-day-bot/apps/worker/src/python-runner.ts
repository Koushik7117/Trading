import { spawn } from "node:child_process";
import { basename } from "node:path";

const maxCapturedBytes = 5 * 1024 * 1024;
const defaultTimeoutMs = 180_000;

export interface PythonExecution {
  stdout: string;
  stderr: string;
  exitCode: number;
  signal: NodeJS.Signals | null;
}

export class PythonToolError extends Error {
  constructor(
    message: string,
    readonly toolName: string,
    readonly exitCode: number | null,
    readonly signal: NodeJS.Signals | null,
    readonly timedOut: boolean,
    readonly outputLimitExceeded: boolean,
    readonly stdout: string,
    readonly stderr: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PythonToolError";
  }
}

export class PythonOutputError extends Error {
  constructor(
    message: string,
    readonly toolName: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "PythonOutputError";
  }
}

export interface PythonRunOptions {
  timeoutMs?: number;
  allowedExitCodes?: readonly number[];
}

export class PythonToolRunner {
  readonly #pythonBinary: string;

  constructor(pythonBinary = process.env.PYTHON_BIN ?? "python3") {
    if (!pythonBinary.trim()) {
      throw new Error("PYTHON_BIN must name a Python executable.");
    }
    this.#pythonBinary = pythonBinary;
  }

  execute(
    scriptPath: string,
    args: readonly string[],
    cwd: string,
    options: PythonRunOptions = {},
  ): Promise<PythonExecution> {
    const toolName = basename(scriptPath, ".py");
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    const allowedExitCodes = options.allowedExitCodes ?? [0];
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      throw new RangeError(
        "Python subprocess timeout must be a positive integer.",
      );
    }

    return new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let outputLimitExceeded = false;
      let settled = false;

      const child = spawn(this.#pythonBinary, ["-I", scriptPath, ...args], {
        cwd,
        env: this.#childEnvironment(),
        shell: false,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const finishError = (error: PythonToolError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timeout);
        reject(error);
      };

      const timeout = setTimeout(() => {
        timedOut = true;
        child.kill();
      }, timeoutMs);

      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");

      child.stdout.on("data", (chunk: string) => {
        if (
          Buffer.byteLength(stdout) + Buffer.byteLength(chunk) >
          maxCapturedBytes
        ) {
          outputLimitExceeded = true;
          child.kill();
          return;
        }
        stdout += chunk;
      });

      child.stderr.on("data", (chunk: string) => {
        if (
          Buffer.byteLength(stderr) + Buffer.byteLength(chunk) >
          maxCapturedBytes
        ) {
          outputLimitExceeded = true;
          child.kill();
          return;
        }
        stderr += chunk;
      });

      child.on("error", (cause: Error) => {
        finishError(
          new PythonToolError(
            `Unable to start ${toolName} with the configured Python executable.`,
            toolName,
            null,
            null,
            false,
            false,
            stdout,
            stderr,
            { cause },
          ),
        );
      });

      child.on("close", (exitCode, signal) => {
        if (settled) {
          return;
        }
        clearTimeout(timeout);
        if (timedOut || outputLimitExceeded) {
          finishError(
            new PythonToolError(
              timedOut
                ? `${toolName} exceeded its ${timeoutMs}ms timeout.`
                : `${toolName} exceeded the captured output limit.`,
              toolName,
              exitCode,
              signal,
              timedOut,
              outputLimitExceeded,
              stdout,
              stderr,
            ),
          );
          return;
        }

        if (exitCode === null || !allowedExitCodes.includes(exitCode)) {
          finishError(
            new PythonToolError(
              `${toolName} exited with code ${String(exitCode)}${stderr.trim() ? `: ${stderr.trim().slice(0, 1000)}` : ""}`,
              toolName,
              exitCode,
              signal,
              false,
              false,
              stdout,
              stderr,
            ),
          );
          return;
        }

        settled = true;
        resolve({ stdout, stderr, exitCode, signal });
      });
    });
  }

  async executeJson<T>(
    scriptPath: string,
    args: readonly string[],
    cwd: string,
    schema: {
      safeParse(
        value: unknown,
      ): { success: true; data: T } | { success: false; error: Error };
    },
    options: PythonRunOptions = {},
  ): Promise<{ data: T; execution: PythonExecution }> {
    const execution = await this.execute(scriptPath, args, cwd, options);
    let output: unknown;
    try {
      output = JSON.parse(execution.stdout) as unknown;
    } catch (cause) {
      throw new PythonOutputError(
        `${basename(scriptPath, ".py")} did not emit valid JSON on stdout.${execution.stderr.trim() ? ` stderr: ${execution.stderr.trim().slice(0, 1000)}` : ""}`,
        basename(scriptPath, ".py"),
        { cause },
      );
    }

    const parsed = schema.safeParse(output);
    if (!parsed.success) {
      throw new PythonOutputError(
        `${basename(scriptPath, ".py")} emitted JSON outside its expected schema: ${parsed.error.message}`,
        basename(scriptPath, ".py"),
        { cause: parsed.error },
      );
    }
    return { data: parsed.data, execution };
  }

  #childEnvironment(): NodeJS.ProcessEnv {
    const names =
      process.platform === "win32"
        ? [
            "PATH",
            "PATHEXT",
            "SYSTEMROOT",
            "WINDIR",
            "TEMP",
            "TMP",
            "LOCALAPPDATA",
            "APPDATA",
            "USERPROFILE",
            "HOMEDRIVE",
            "HOMEPATH",
            "LANG",
          ]
        : ["PATH", "HOME", "LANG", "LC_ALL", "TMPDIR"];
    const environment: NodeJS.ProcessEnv = {};
    for (const name of names) {
      const value = process.env[name];
      if (value !== undefined) {
        environment[name] = value;
      }
    }
    if (process.env.SEC_USER_AGENT !== undefined) {
      environment.SEC_USER_AGENT = process.env.SEC_USER_AGENT;
    }
    return environment;
  }
}
