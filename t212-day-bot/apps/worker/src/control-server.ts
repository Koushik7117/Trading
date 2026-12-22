import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  ConfigConflictError,
  ConfigValidationError,
  readConfigSnapshot,
  saveConfig,
} from "./config-store.js";
import { WorkerConflictError, type WorkerSupervisor } from "./supervisor.js";

export interface ControlServerOptions {
  supervisor: WorkerSupervisor;
  configPath: string;
  environment: () => string;
  authorize: (accessToken: string) => Promise<boolean>;
  onError: (message: string) => void;
}

export function createControlServer(options: ControlServerOptions): Server {
  return createServer((request, response) => {
    void handle(request, response, options).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof ConfigValidationError) {
        send(response, 422, { error: message, issues: error.issues });
      } else if (
        error instanceof ConfigConflictError ||
        error instanceof WorkerConflictError
      ) {
        send(response, 409, { error: message });
      } else if (error instanceof SyntaxError) {
        send(response, 400, { error: message });
      } else {
        options.onError(message);
        send(response, 500, { error: message });
      }
    });
  });
}

/** Accepts only a live Supabase session that belongs to the owner. */
export function createOwnerAuthorizer(
  supabaseUrl: string,
  anonKey: string,
  ownerEmail: string,
  fetchImpl: typeof fetch = fetch,
): (accessToken: string) => Promise<boolean> {
  const verified = new Map<string, number>();
  return async (accessToken) => {
    if ((verified.get(accessToken) ?? 0) > Date.now()) {
      return true;
    }
    const response = await fetchImpl(new URL("/auth/v1/user", supabaseUrl), {
      headers: { apikey: anonKey, authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return false;
    }
    const user = (await response.json()) as { email?: string };
    if (user.email?.toLowerCase() !== ownerEmail.toLowerCase()) {
      return false;
    }
    verified.clear();
    verified.set(accessToken, Date.now() + 60_000);
    return true;
  };
}

async function handle(
  request: IncomingMessage,
  response: ServerResponse,
  options: ControlServerOptions,
): Promise<void> {
  const token = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
  if (token === undefined || !(await options.authorize(token))) {
    send(response, 401, { error: "Sign in as the owner to use bot controls." });
    return;
  }
  const { supervisor, configPath } = options;
  const route = `${request.method} ${request.url?.split("?")[0]}`;

  if (route === "GET /api/config") {
    send(response, 200, readConfigSnapshot(configPath));
    return;
  }
  if (route === "PUT /api/config") {
    const body = (await readJson(request)) as {
      config?: unknown;
      revision?: unknown;
    };
    send(response, 200, saveConfig(configPath, body?.config, body?.revision));
    return;
  }
  if (route === "GET /api/worker") {
    send(response, 200, {
      ...(await supervisor.status()),
      environment: options.environment(),
    });
    return;
  }

  const action = /^POST \/api\/worker\/(start|stop|restart)$/.exec(route)?.[1];
  if (action === "start") {
    await supervisor.start();
  } else if (action === "stop" || action === "restart") {
    const { managed, state } = await supervisor.status();
    if (!managed) {
      throw new WorkerConflictError(
        "This worker was started outside the dashboard. Stop it in its own terminal.",
      );
    }
    // Stopping can take as long as an open order, so the UI polls for progress.
    if (state === "stopping") {
      throw new WorkerConflictError("The worker is already stopping.");
    }
    const pending =
      action === "stop" ? supervisor.stop() : supervisor.restart();
    void pending.catch((error: unknown) => {
      options.onError(error instanceof Error ? error.message : String(error));
    });
  } else {
    send(response, 404, { error: "Not found" });
    return;
  }
  send(response, 202, {
    ...(await supervisor.status()),
    environment: options.environment(),
  });
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) {
      throw new SyntaxError("Request body is too large.");
    }
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(body));
}
