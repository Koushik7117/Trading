import {
  createLogger,
  type BotConfig,
  type BotRpcApi,
  type StopRpcApi,
  type TradingEnvironment,
} from "@t212/core";
import type { Trading212Client } from "@t212/t212";
import { AlpacaMarketData } from "./alpaca-market-data.js";
import type { CandidateCardService } from "./card-service.js";
import type { PackBridge } from "./pack-bridge.js";
import { StopReplacementService } from "./stop-replacement-service.js";

const logger = createLogger();

/**
 * Demo only. Recovery of existing replacements runs even when new proposals are
 * disabled or Alpaca keys are missing.
 */
export async function createStopReplacementService(
  rpc: BotRpcApi,
  broker: Trading212Client,
  pack: PackBridge,
  cards: CandidateCardService,
  config: BotConfig,
  environment: TradingEnvironment,
): Promise<StopReplacementService | undefined> {
  const { enabled } = config.dynamicStop;
  if (environment !== "demo") {
    if (enabled) {
      logger.warn("Dynamic stop-loss is demo only; it is off for this worker.");
    }
    return undefined;
  }
  if (!supportsStops(rpc)) {
    throw new Error("The worker RPC client lacks stop replacement methods.");
  }
  try {
    await rpc.getStopReplacements(environment);
  } catch (error) {
    const message = `Dynamic stop-loss is off: apply the Supabase migration 20261226160000 and restart the worker. ${error instanceof Error ? error.message : String(error)}`;
    logger.error(message);
    if (enabled) {
      await cards.notifyAlert("Dynamic stop-loss unavailable", message);
    }
    return undefined;
  }

  const keyId = process.env.ALPACA_API_KEY_ID?.trim();
  const secret = process.env.ALPACA_API_SECRET_KEY?.trim();
  let market: Pick<AlpacaMarketData, "latest" | "latestQuote">;
  let proposals = config;
  if (keyId && secret) {
    market = new AlpacaMarketData(
      keyId,
      secret,
      config.dynamicStop.marketDataMaxAgeSeconds,
    );
  } else {
    const unavailable = (): Promise<never> =>
      Promise.reject(new Error("Alpaca API keys are not configured."));
    market = { latest: unavailable, latestQuote: unavailable };
    proposals = {
      ...config,
      dynamicStop: { ...config.dynamicStop, enabled: false },
    };
    if (enabled) {
      logger.error("Dynamic stop-loss proposals need Alpaca API keys in .env");
    }
  }
  logger.info(
    { enabled: proposals.dynamicStop.enabled },
    "Dynamic stop-loss recovery ready",
  );
  return new StopReplacementService(
    rpc,
    broker,
    market,
    pack,
    cards,
    proposals,
    environment,
  );
}

function supportsStops(rpc: BotRpcApi): rpc is BotRpcApi & StopRpcApi {
  return "getStopReplacements" in rpc;
}
