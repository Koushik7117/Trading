import { useCallback, useEffect, useRef, useState } from "react";
import type { BotConfig, BrowserRpcApi, Json } from "@t212/core/browser";
import { browserApi } from "./supabase.js";

export interface WorkerStatus {
  state: "stopped" | "starting" | "running" | "stopping";
  managed: boolean;
  pid: number | null;
  startedAt: string | null;
  lastError: string | null;
  configStale: boolean;
  logs: string[];
  environment: string;
}

export interface ConfigSnapshot {
  config: BotConfig;
  revision: string;
}

export type WorkerAction = "start" | "stop" | "restart";

export class ControlError extends Error {
  constructor(
    message: string,
    readonly issues: { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

async function request<T>(path: string, init: RequestInit = {}): Promise<T> {
  if (
    !import.meta.env.DEV &&
    !["localhost", "127.0.0.1", "::1", "[::1]"].includes(
      window.location.hostname,
    )
  ) {
    if (browserApi === null) {
      throw new ControlError(
        "Supabase is not configured for the control relay.",
      );
    }
    return relayRequest<T>(browserApi, path, init);
  }
  const session = await browserApi?.auth.getSession();
  const token = session?.data.session?.access_token;
  let response: Response;
  let body: { error?: string; issues?: ControlError["issues"] };
  try {
    response = await fetch(path, {
      ...init,
      headers: {
        authorization: `Bearer ${token ?? ""}`,
        "content-type": "application/json",
      },
    });
    body = (await response.json()) as typeof body;
  } catch {
    throw new ControlError(
      "The bot control service is not reachable. Run `npm run control` in the project folder.",
    );
  }
  if (!response.ok) {
    throw new ControlError(body.error ?? "Request failed.", body.issues);
  }
  return body as T;
}

const relayOperations: Record<string, string> = {
  "GET /api/config": "get_config",
  "PUT /api/config": "save_config",
  "GET /api/worker": "get_worker",
  "POST /api/worker/start": "start",
  "POST /api/worker/stop": "stop",
  "POST /api/worker/restart": "restart",
};

function isObject(
  value: Json | undefined,
): value is { [key: string]: Json | undefined } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function bounded<T>(promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("Supabase request timed out.")),
          7_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export async function relayRequest<T>(
  api: Pick<BrowserRpcApi, "submitControlRequest" | "getControlResult">,
  path: string,
  init: RequestInit = {},
): Promise<T> {
  const operation = relayOperations[`${init.method ?? "GET"} ${path}`];
  if (operation === undefined) {
    throw new ControlError("Unsupported control request.");
  }
  const environment =
    import.meta.env.VITE_T212_ENV === "live" ? "live" : "demo";
  const payload: Json =
    typeof init.body === "string" ? JSON.parse(init.body) : {};
  let id: string;
  try {
    id = await bounded(
      api.submitControlRequest(environment, operation, payload),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ControlError(
      `${message} The request may have been submitted; verify the outcome before retrying.`,
    );
  }
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    let result: Json;
    try {
      result = await bounded(api.getControlResult(id));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new ControlError(
        `${message} The request may have executed; verify the outcome before retrying.`,
      );
    }
    if (
      !isObject(result) ||
      typeof result.state !== "string" ||
      typeof result.expired !== "boolean"
    ) {
      throw new ControlError(
        "Invalid control relay response; check the control service.",
      );
    }
    if (result.state === "done") {
      const response = result.response;
      if (
        !isObject(response) ||
        typeof response.status !== "number" ||
        !isObject(response.body)
      ) {
        throw new ControlError(
          "Invalid control relay result; verify the request outcome.",
        );
      }
      if (response.status < 200 || response.status >= 300) {
        const issues = Array.isArray(response.body.issues)
          ? response.body.issues.filter(
              (issue): issue is { path: string; message: string } =>
                isObject(issue) &&
                typeof issue.path === "string" &&
                typeof issue.message === "string",
            )
          : [];
        throw new ControlError(
          typeof response.body.error === "string"
            ? response.body.error
            : "Control request failed.",
          issues,
        );
      }
      return response.body as T;
    }
    if (result.expired && result.state === "pending") {
      throw new ControlError(
        "The control service did not respond. Start it with CONTROL_RELAY_ENABLED=true and check its logs.",
      );
    }
    if (result.state !== "pending" && result.state !== "claimed") {
      throw new ControlError(
        "Invalid control relay state; verify the request outcome.",
      );
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
  }
  throw new ControlError(
    "The control request timed out. Its outcome is unknown; check the worker and configuration before retrying.",
  );
}

export const getConfig = () => request<ConfigSnapshot>("/api/config");

export const putConfig = (snapshot: ConfigSnapshot) =>
  request<ConfigSnapshot>("/api/config", {
    method: "PUT",
    body: JSON.stringify(snapshot),
  });

export interface WorkerControl {
  status: WorkerStatus | null;
  error: string | null;
  pending: boolean;
  run: (action: WorkerAction) => Promise<void>;
}

export function useWorkerControl(active: boolean): WorkerControl {
  const [status, setStatus] = useState<WorkerStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const polling = useRef(false);

  const poll = useCallback(async (): Promise<void> => {
    if (polling.current) {
      return;
    }
    polling.current = true;
    try {
      setStatus(await request<WorkerStatus>("/api/worker"));
      setError(null);
    } catch (cause) {
      setStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      polling.current = false;
    }
  }, []);

  useEffect(() => {
    if (!active) {
      return;
    }
    void poll();
    const interval = window.setInterval(() => void poll(), 2_000);
    return () => window.clearInterval(interval);
  }, [active, poll]);

  const run = useCallback(
    async (action: WorkerAction): Promise<void> => {
      setPending(true);
      setActionError(null);
      try {
        setStatus(
          await request<WorkerStatus>(`/api/worker/${action}`, {
            method: "POST",
          }),
        );
      } catch (cause) {
        setActionError(cause instanceof Error ? cause.message : String(cause));
        await poll();
      } finally {
        setPending(false);
      }
    },
    [poll],
  );

  return { status, error: actionError ?? error, pending, run };
}
