import { createLogger } from "@t212/core";
import { Trading212Client } from "./index.js";

const logger = createLogger().child({
  environment: process.env.T212_ENV ?? "demo",
});

async function main(): Promise<void> {
  try {
    const client = Trading212Client.fromEnvironment();
    const summary = await client.getAccountSummary();
    const positions = await client.getPositions();
    const pendingOrders = await client.getPendingOrders();
    const instruments = await client.getInstruments();

    logger.info(
      { environment: client.environment },
      "Trading 212 read-only connection check",
    );
    logger.info(
      { currency: summary.currency, cash: summary.cash },
      "Account currency and cash",
    );
    logger.info(
      {
        positions: positions.map((position) => ({
          ticker: position.instrument.ticker,
          quantity: position.quantity,
          currentPrice: position.currentPrice,
        })),
      },
      "Open positions",
    );
    logger.info(
      {
        pendingOrders: pendingOrders.map((order) => ({
          id: order.id,
          ticker: order.ticker,
          side: order.side,
          type: order.type,
          status: order.status,
          quantity: order.quantity,
        })),
      },
      "Pending orders",
    );
    logger.info(
      {
        usEquityInstrumentCount: instruments.filter((instrument) =>
          instrument.ticker.endsWith("_US_EQ"),
        ).length,
      },
      "US equity instruments loaded",
    );
  } catch (error) {
    logger.error(
      {
        error: error instanceof Error ? error.message : String(error),
      },
      "Trading 212 read-only connection check failed",
    );
    process.exitCode = 1;
  }
}

await main();
