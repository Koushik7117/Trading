import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createLogger, type PnlRpcApi } from "@t212/core";
import { getSupportedUsTickerSnapshot } from "@t212/t212";
import { createStopReplacementService } from "./stop-replacement-setup.js";
import {
  createOfflinePipeline,
  createLivePipeline,
} from "./candidate-pipeline.js";
import {
  CandidateCardService,
  loadApprovalCardConfiguration,
} from "./card-service.js";
import { ExecutionService } from "./execution-service.js";
import { createNotifier, EmailNotifier } from "./notifier.js";
import { MarketMovers } from "./market-movers.js";
import { PremarketMovers } from "./premarket-movers.js";
import { PackBridge } from "./pack-bridge.js";
import { purgeExpiredRecords } from "./purge.js";
import { RiskMonitor } from "./risk-monitor.js";
import { CycleScheduler, formatNewYorkTime } from "./scheduler.js";
import { SellPnlReconciler } from "./sell-pnl.js";
import { validateStartup } from "./startup.js";
import { acquireWorkerLock } from "./worker-lock.js";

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
  await acquireWorkerLock();

  const timers: NodeJS.Timeout[] = [];
  const inFlight = new Set<Promise<unknown>>();
  let stopRequested = false;
  let markStarted: () => void = () => {};
  const started = new Promise<void>((resolve) => {
    markStarted = resolve;
  });

  const run = (task: () => Promise<unknown>, failureMessage: string): void => {
    const promise = task()
      .catch((error: unknown) => {
        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          failureMessage,
        );
      })
      .finally(() => inFlight.delete(promise));
    inFlight.add(promise);
  };

  // Let in-flight order and risk work finish before exiting.
  const shutdown = async (): Promise<void> => {
    if (stopRequested) {
      return;
    }
    stopRequested = true;
    logger.info("Worker stop requested");
    await started;
    timers.forEach(clearInterval);
    scheduler.stop();
    while (inFlight.size > 0 || scheduler.busy) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    logger.info("Worker stopped");
    process.exit(0);
  };

  // Present only when the dashboard control service started this worker.
  if (process.send !== undefined) {
    process.on("message", (message: { type?: string }) => {
      if (message?.type === "shutdown") {
        void shutdown();
      }
    });
    process.on("disconnect", () => void shutdown());
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  }

  const pipeline = createLivePipeline(startup.config, startup.environment);
  const movers = startup.config.marketMovers.enabled
    ? new MarketMovers(process.env.MASSIVE_API_KEY ?? "")
    : undefined;
  if (movers !== undefined) {
    pipeline.options.movers = movers;
  }
  const { rpc, broker } = pipeline.options;
  if (rpc === undefined || broker === undefined) {
    throw new Error(
      "Live execution requires the Supabase RPC and Trading 212 clients.",
    );
  }
  if (!("setOrderRealisedPnl" in rpc)) {
    throw new Error("The worker RPC client lacks sell P&L methods.");
  }
  const pnlRpc = rpc as typeof rpc & PnlRpcApi;
  const instruments = await broker.getInstruments();
  await rpc.syncSupportedTickers(
    startup.environment,
    getSupportedUsTickerSnapshot(instruments),
  );
  const pack = new PackBridge();
  if (movers !== undefined) {
    const premarket = new PremarketMovers(
      movers,
      broker,
      rpc,
      pack,
      EmailNotifier.fromEnvironment(process.env),
      startup.environment,
    );
    run(
      () => premarket.tick(new Date(), true),
      "Pre-market movers scan failed",
    );
    timers.push(
      setInterval(
        () => run(() => premarket.tick(), "Pre-market movers scan failed"),
        60_000,
      ),
    );
  }
  const cardService = new CandidateCardService(
    rpc,
    createNotifier(startup.config),
    startup.config,
    startup.environment,
    loadApprovalCardConfiguration(),
    undefined,
    {
      gbpUsd: async () => {
        const fx = await pack.quote(
          ["GBPUSD=X"],
          formatNewYorkTime(new Date()),
          process.cwd(),
        );
        return fx.quotes["GBPUSD=X"]?.price;
      },
      save: (cardId, estimate) => pnlRpc.setCardEstimatedPnl(cardId, estimate),
    },
  );
  const stops = await createStopReplacementService(
    rpc,
    broker,
    pack,
    cardService,
    startup.config,
    startup.environment,
  );
  const executionService = new ExecutionService(
    rpc,
    broker,
    pack,
    cardService,
    startup.config,
    startup.environment,
    stops,
  );
  const riskMonitor = new RiskMonitor(
    rpc,
    broker,
    pack,
    cardService,
    startup.config,
    startup.environment,
    stops === undefined
      ? undefined
      : () => stops.rpc.getStopCoverage(startup.environment),
  );

  await riskMonitor.tick();
  await executionService.tick();
  timers.push(
    setInterval(
      () => run(() => executionService.tick(), "Execution cycle failed"),
      1_000,
    ),
    setInterval(
      () => run(() => riskMonitor.tick(), "Daily risk cycle failed"),
      30_000,
    ),
  );

  if (stops !== undefined) {
    timers.push(
      setInterval(
        () => run(() => stops.propose(), "Dynamic stop check failed"),
        15_000,
      ),
    );
  }

  const sellPnl = new SellPnlReconciler(pnlRpc, broker, startup.environment);
  run(() => sellPnl.tick(), "Realised P&L reconciliation failed");
  timers.push(
    setInterval(
      () => run(() => sellPnl.tick(), "Realised P&L reconciliation failed"),
      60_000,
    ),
  );

  const purge = async (): Promise<void> => {
    const purged = await purgeExpiredRecords(
      rpc,
      startup.config,
      startup.environment,
    );
    if (purged !== null) {
      logger.info({ purged }, "Record purge completed");
    }
  };
  run(purge, "Record purge failed");
  timers.push(
    setInterval(() => run(purge, "Record purge failed"), 60 * 60 * 1_000),
  );

  const scheduler = new CycleScheduler(pipeline, startup.config, {
    maintenance: async () => {
      await riskMonitor.tick();
      await cardService.expirePendingCards();
    },
    onCycle: async (result) => {
      await cardService.processCycle(result);
    },
  });
  scheduler.start();
  markStarted();
  process.send?.({ type: "ready" });
}
