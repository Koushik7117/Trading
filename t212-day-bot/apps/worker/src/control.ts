import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  createControlRelayWorkerApi,
  createLogger,
  getTradingEnvironment,
} from "@t212/core";
import { configRevision, readConfigSnapshot } from "./config-store.js";
import {
  createControlServer,
  createOwnerAuthorizer,
} from "./control-server.js";
import { startControlRelay } from "./control-relay.js";
import { WorkerSupervisor } from "./supervisor.js";
import { isWorkerLockHeld } from "./worker-lock.js";

const logger = createLogger();
const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
const configPath = fileURLToPath(
  new URL("../../../config/bot.config.json", import.meta.url),
);
const workerEntry = fileURLToPath(new URL("./index.js", import.meta.url));
const workerDirectory = fileURLToPath(new URL("../", import.meta.url));

// Read without changing process.env so a restarted worker sees .env edits.
function environmentValues(): NodeJS.ProcessEnv {
  const fileValues = existsSync(envFile)
    ? parseEnv(readFileSync(envFile, "utf8"))
    : {};
  return { ...fileValues, ...process.env };
}

const values = environmentValues();
const supabaseUrl = values.SUPABASE_URL;
const anonKey = values.SUPABASE_ANON_KEY || values.VITE_SUPABASE_ANON_KEY;
const ownerEmail = values.OWNER_EMAIL;
if (!supabaseUrl || !anonKey || !ownerEmail) {
  throw new Error(
    "The control service needs SUPABASE_URL, SUPABASE_ANON_KEY and OWNER_EMAIL.",
  );
}

const supervisor = new WorkerSupervisor({
  spawnWorker: () =>
    spawn(process.execPath, [workerEntry], {
      cwd: workerDirectory,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      windowsHide: true,
    }),
  isExternalRunning: () => isWorkerLockHeld(),
  configRevision: () => configRevision(configPath),
  stopTimeoutMs: () => {
    try {
      const { config } = readConfigSnapshot(configPath);
      return (config.order.executionTimeoutSeconds + 60) * 1_000;
    } catch {
      return 180_000;
    }
  },
});

const port = Number(values.CONTROL_PORT || 8787);
const controlOptions = {
  supervisor,
  configPath,
  environment: () => environmentValues().T212_ENV || "demo",
  authorize: createOwnerAuthorizer(supabaseUrl, anonKey, ownerEmail),
  onError: (message: string) =>
    logger.error({ error: message }, "Control error"),
};
const server = createControlServer(controlOptions);
let stopRelay: (() => Promise<void>) | undefined;
if (values.CONTROL_RELAY_ENABLED === "true") {
  if (!values.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error("The control relay needs SUPABASE_SERVICE_ROLE_KEY.");
  }
  const relay = createControlRelayWorkerApi(
    supabaseUrl,
    values.SUPABASE_SERVICE_ROLE_KEY,
  );
  stopRelay = startControlRelay(
    relay,
    () => getTradingEnvironment(environmentValues()),
    controlOptions,
  );
  logger.info("Supabase control relay enabled");
}
server.listen(port, "127.0.0.1", () => {
  logger.info({ port }, "Bot control service listening on 127.0.0.1");
});

let closing = false;
const close = (): void => {
  if (closing) {
    return;
  }
  closing = true;
  server.close();
  void Promise.resolve()
    .then(() => stopRelay?.())
    .then(() => supervisor.stop())
    .catch((error: unknown) =>
      logger.error({ error }, "Failed to stop the control service cleanly"),
    )
    .finally(() => process.exit(0));
};
process.on("SIGINT", close);
process.on("SIGTERM", close);
