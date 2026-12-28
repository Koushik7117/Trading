import { randomUUID } from "node:crypto";
import type {
  ControlRelayWorkerApi,
  Json,
  TradingEnvironment,
} from "@t212/core";
import {
  controlErrorResponse,
  executeControlRequest,
  type ControlServerOptions,
} from "./control-server.js";

const routes: Record<string, string> = {
  get_config: "GET /api/config",
  save_config: "PUT /api/config",
  get_worker: "GET /api/worker",
  start: "POST /api/worker/start",
  stop: "POST /api/worker/stop",
  restart: "POST /api/worker/restart",
};

export async function processControlRelayRequest(
  api: ControlRelayWorkerApi,
  environment: TradingEnvironment,
  instanceId: string,
  options: ControlServerOptions,
  isStopped: () => boolean = () => false,
): Promise<void> {
  const claim = await api.claimControlRequest(environment, instanceId);
  if (
    claim === null ||
    typeof claim !== "object" ||
    Array.isArray(claim) ||
    typeof claim.lease !== "boolean"
  ) {
    throw new Error("Invalid control relay claim response.");
  }
  if (!claim.lease) {
    throw new Error(
      "Another control service holds the relay lease for this environment.",
    );
  }
  if (claim.id === undefined) {
    return;
  }
  if (
    typeof claim.id !== "string" ||
    typeof claim.operation !== "string" ||
    typeof claim.expires_at !== "string" ||
    !Object.hasOwn(routes, claim.operation) ||
    claim.payload === null ||
    typeof claim.payload !== "object" ||
    Array.isArray(claim.payload)
  ) {
    throw new Error(
      "Invalid claimed control request; it will not be executed.",
    );
  }

  let result: { status: number; body: unknown };
  try {
    const expiresAt = Date.parse(claim.expires_at);
    if (isStopped()) {
      throw new Error(
        "The control service is stopping; the request was not executed.",
      );
    }
    if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
      throw new Error("The control request expired before execution.");
    }
    result = await executeControlRequest(
      routes[claim.operation]!,
      claim.payload,
      options,
    );
  } catch (error) {
    result = controlErrorResponse(error, options.onError);
  }
  const response: Json = JSON.parse(JSON.stringify(result));
  if (!(await api.finishControlRequest(claim.id, response))) {
    throw new Error(
      "The control request result could not be recorded; verify its outcome.",
    );
  }
}

export function startControlRelay(
  api: ControlRelayWorkerApi,
  environment: () => TradingEnvironment,
  options: ControlServerOptions,
): () => Promise<void> {
  const instanceId = randomUUID();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  let lastError = "";
  const schedule = (): void => {
    inFlight = poll();
  };
  const poll = async (): Promise<void> => {
    try {
      await processControlRelayRequest(
        api,
        environment(),
        instanceId,
        options,
        () => stopped,
      );
      lastError = "";
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message !== lastError) {
        options.onError(`Control relay: ${message}`);
        lastError = message;
      }
    } finally {
      if (!stopped) {
        timer = setTimeout(schedule, 1500);
      }
    }
  };
  schedule();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await inFlight;
  };
}
