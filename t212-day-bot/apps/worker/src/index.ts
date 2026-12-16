import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createOfflinePipeline,
  createLivePipeline,
} from "./candidate-pipeline.js";
import {
  CandidateCardService,
  loadApprovalCardConfiguration,
} from "./card-service.js";
import { createNotifier } from "./notifier.js";
import { CycleScheduler } from "./scheduler.js";
import { validateStartup } from "./startup.js";

const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) {
  process.loadEnvFile(envFile);
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== "--offline")) {
  throw new Error("Usage: worker [--offline]");
}
const offline = args[0] === "--offline";
const startup = validateStartup(
  offline ? { ...process.env, T212_ENV: "demo" } : process.env,
);

if (offline) {
  const pipeline = createOfflinePipeline(startup.config, "demo");
  const result = await pipeline.runCycle();
  console.log(JSON.stringify(result, null, 2));
} else {
  const pipeline = createLivePipeline(startup.config, startup.environment);
  if (pipeline.options.rpc === undefined) {
    throw new Error("Live candidate scans require the Supabase RPC client.");
  }
  const cardService = new CandidateCardService(
    pipeline.options.rpc,
    createNotifier(startup.config),
    startup.config,
    startup.environment,
    loadApprovalCardConfiguration(),
  );
  new CycleScheduler(pipeline, startup.config, {
    maintenance: async () => {
      await cardService.expirePendingCards();
    },
    onCycle: async (result) => {
      await cardService.processCycle(result);
    },
  }).start();
}
