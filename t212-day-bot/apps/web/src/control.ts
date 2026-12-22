import { useCallback, useEffect, useState } from "react";
import type { BotConfig } from "@t212/core/browser";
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

  const poll = useCallback(async (): Promise<void> => {
    try {
      setStatus(await request<WorkerStatus>("/api/worker"));
      setError(null);
    } catch (cause) {
      setStatus(null);
      setError(cause instanceof Error ? cause.message : String(cause));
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
