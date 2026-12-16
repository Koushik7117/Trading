import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createWorkerRpcApi,
  getTradingEnvironment,
} from "../packages/core/dist/index.js";
import {
  getSupportedUsTickerSnapshot,
  Trading212Client,
} from "../packages/t212/dist/index.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const envPath = resolve(root, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

try {
  const requestedTicker = process.argv[2]?.trim().toUpperCase();
  if (
    process.argv.length > 3 ||
    (requestedTicker !== undefined &&
      !/^[A-Z][A-Z0-9.]{0,9}$/.test(requestedTicker))
  ) {
    throw new Error("Usage: npm run t212:sync-instruments -- [US_TICKER]");
  }

  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!supabaseUrl) {
    throw new Error(
      "SUPABASE_URL is missing. Set it in the repository-root .env or worker environment.",
    );
  }
  if (!serviceRoleKey) {
    throw new Error(
      "SUPABASE_SERVICE_ROLE_KEY is missing. Set it in the worker environment or use the Windows npm command to enter it securely.",
    );
  }

  const environment = getTradingEnvironment(process.env);
  const broker = Trading212Client.fromEnvironment();
  const instruments = await broker.getInstruments();
  const supportedTickers = getSupportedUsTickerSnapshot(instruments);
  const rpc = createWorkerRpcApi(supabaseUrl, serviceRoleKey);
  await rpc.syncSupportedTickers(environment, supportedTickers);

  console.log(
    `Synced ${supportedTickers.length} US-equity instruments to Supabase (${environment}).`,
  );
  if (requestedTicker) {
    const supported = supportedTickers.some(
      ({ symbol }) => symbol === requestedTicker,
    );
    console.log(
      `${requestedTicker}: ${supported ? "available" : "not returned by Trading 212 for this environment"}.`,
    );
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Trading 212 instrument sync failed: ${message}`);
  process.exitCode = 1;
}
