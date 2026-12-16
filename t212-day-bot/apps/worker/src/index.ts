import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createLogger } from "@t212/core";
import {
  createOfflinePipeline,
  createLivePipeline,
} from "./candidate-pipeline.js";
import {
  CandidateCardService,
  loadApprovalCardConfiguration,
} from "./card-service.js";
import { ExecutionService } from "./execution-service.js";
import { createNotifier } from "./notifier.js";
import { PackBridge } from "./pack-bridge.js";
import { RiskMonitor } from "./risk-monitor.js";
import { CycleScheduler } from "./scheduler.js";
import { validateStartup } from "./startup.js";

const logger = createLogger();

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
  const { rpc, broker } = pipeline.options;
  if (rpc === undefined || broker === undefined) {
    throw new Error(
      "Live execution requires the Supabase RPC and Trading 212 clients.",
    );
  }
  const instruments = await broker.getInstruments();
  await rpc.syncSupportedTickers(
    startup.environment,
    instruments.flatMap(({ ticker }) => {
      const normalized = ticker.toUpperCase();
      if (!normalized.endsWith("_US_EQ")) {
        return [];
      }
      const symbol = normalized.slice(0, -"_US_EQ".length);
      if (!/^[A-Z][A-Z0-9.]{0,9}$/.test(symbol)) {
        return [];
      }
      return [{ symbol, ticker: normalized }];
    }),
  );
  const pack = new PackBridge();
  const cardService = new CandidateCardService(
    rpc,
    createNotifier(startup.config),
    startup.config,
    startup.environment,
    loadApprovalCardConfiguration(),
  );
  const executionService = new ExecutionService(
    rpc,
    broker,
    pack,
    cardService,
    startup.config,
    startup.environment,
  );
  const riskMonitor = new RiskMonitor(
    rpc,
    broker,
    pack,
    cardService,
    startup.config,
    startup.environment,
  );

  await riskMonitor.tick();
  await executionService.tick();
  setInterval(() => {
    void executionService.tick().catch((error: unknown) => {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Execution cycle failed",
      );
    });
  }, 1_000);
  setInterval(() => {
    void riskMonitor.tick().catch((error: unknown) => {
      logger.error(
        { error: error instanceof Error ? error.message : String(error) },
        "Daily risk cycle failed",
      );
    });
  }, 30_000);

  new CycleScheduler(pipeline, startup.config, {
    maintenance: async () => {
      await riskMonitor.tick();
      await cardService.expirePendingCards();
    },
    onCycle: async (result) => {
      await cardService.processCycle(result);
    },
  }).start();
}
