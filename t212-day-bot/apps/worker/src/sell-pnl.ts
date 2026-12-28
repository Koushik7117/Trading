import {
  createLogger,
  type BotRpcApi,
  type OrderRow,
  type PnlRpcApi,
  type TradingEnvironment,
} from "@t212/core";
import type {
  T212HistoricalOrder,
  T212Position,
  Trading212Client,
} from "@t212/t212";

const logger = createLogger();

const retryBaseMs = 60_000;
const retryMaxMs = 60 * 60_000;

/**
 * Estimated GBP profit or loss of selling `quantity` at a USD reference price,
 * against the position's average GBP cost. Undefined when it cannot be known.
 */
export function estimateSellPnlGbp(
  position: T212Position,
  quantity: number,
  referencePrice: number,
  gbpUsd: number,
): number | undefined {
  const { currency, totalCost } = position.walletImpact;
  if (
    position.instrument.currency?.toUpperCase() !== "USD" ||
    currency?.toUpperCase() !== "GBP" ||
    !(gbpUsd > 0) ||
    !(quantity > 0) ||
    !(position.quantity >= quantity)
  ) {
    return undefined;
  }
  const estimate =
    (quantity * referencePrice) / gbpUsd -
    totalCost * (quantity / position.quantity);
  return Number.isFinite(estimate) ? roundMoney(estimate) : undefined;
}

/**
 * Broker-reported realised GBP P&L of one order, or undefined unless every
 * filled share is present with a GBP value.
 */
export function realisedPnlGbp(
  order: Pick<OrderRow, "broker_order_id" | "quantity">,
  history: readonly T212HistoricalOrder[],
): number | undefined {
  const fills = new Map<number, NonNullable<T212HistoricalOrder["fill"]>>();
  let expected = Math.abs(order.quantity);
  for (const item of history) {
    if (String(item.order.id) !== order.broker_order_id || !item.fill) {
      continue;
    }
    if (item.order.side !== "SELL") {
      return undefined;
    }
    expected = Math.abs(item.order.filledQuantity ?? expected);
    fills.set(item.fill.id, item.fill);
  }

  let quantity = 0;
  let total = 0;
  for (const fill of fills.values()) {
    const impact = fill.walletImpact;
    if (
      impact?.currency?.toUpperCase() !== "GBP" ||
      typeof impact.realisedProfitLoss !== "number"
    ) {
      return undefined;
    }
    quantity += fill.quantity;
    total += impact.realisedProfitLoss;
  }
  if (fills.size === 0 || quantity + 1e-6 < expected) {
    return undefined;
  }
  return roundMoney(total);
}

export class SellPnlReconciler {
  #running = false;
  readonly #retries = new Map<string, { attempts: number; nextAt: number }>();

  constructor(
    readonly rpc: Pick<BotRpcApi, "getOrders"> &
      Pick<PnlRpcApi, "setOrderRealisedPnl">,
    readonly broker: Pick<Trading212Client, "getRecentOrderHistory">,
    readonly environment: TradingEnvironment,
  ) {}

  async tick(now = Date.now()): Promise<void> {
    if (this.#running) {
      return;
    }
    this.#running = true;
    try {
      const orders = await this.rpc.getOrders(null, 500, this.environment);
      // `undefined` means the migration is not applied; only `null` is pending.
      const missing = orders.filter(
        (order) =>
          order.side === "sell" &&
          ["stop", "exit"].includes(order.order_type) &&
          order.status === "filled" &&
          order.realised_pnl_gbp === null,
      );
      if (
        !missing.some(
          (order) => (this.#retries.get(order.id)?.nextAt ?? 0) <= now,
        )
      ) {
        return;
      }
      const history = await this.broker.getRecentOrderHistory((items) =>
        missing.every((order) => realisedPnlGbp(order, items) !== undefined),
      );
      for (const order of missing) {
        const value = realisedPnlGbp(order, history);
        if (value === undefined) {
          const attempts = this.#retries.get(order.id)?.attempts ?? 0;
          this.#retries.set(order.id, {
            attempts: attempts + 1,
            nextAt: now + Math.min(retryMaxMs, retryBaseMs * 2 ** attempts),
          });
          continue;
        }
        await this.rpc.setOrderRealisedPnl(order.id, value);
        this.#retries.delete(order.id);
        logger.info(
          { brokerOrderId: order.broker_order_id },
          "Recorded realised P&L for a filled sell",
        );
      }
    } finally {
      this.#running = false;
    }
  }
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}
