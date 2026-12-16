import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import {
  createWorkerRpcApi,
  getTradingEnvironment,
} from "../packages/core/dist/index.js";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const envPath = resolve(root, ".env");
if (existsSync(envPath)) {
  process.loadEnvFile(envPath);
}

try {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const ownerEmail = process.env.OWNER_EMAIL?.trim();
  if (!supabaseUrl || !serviceRoleKey || !ownerEmail) {
    throw new Error(
      "Set SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, and OWNER_EMAIL in the worker environment.",
    );
  }

  const environment = getTradingEnvironment(process.env);
  const rpc = createWorkerRpcApi(supabaseUrl, serviceRoleKey);
  await rpc.configureOwnerEmail(ownerEmail, environment);
  console.log(`Supabase OWNER_EMAIL configured for the ${environment} environment.`);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`OWNER_EMAIL configuration failed: ${message}`);
  process.exitCode = 1;
}
