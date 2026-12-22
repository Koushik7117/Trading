import type {
  OrderRow,
  PositionSnapshotRow,
  TradeCardRow,
} from "@t212/core/browser";

export interface PositionPlan {
  limitPrice: number | null;
  fillPrice: number;
  stopPrice: number | null;
  targetPrice: number | null;
  maxLossGbp: number;
  targetProfitGbp: number | null;
  targetProfitPct: number | null;
}

export function getPositionPlan(
  position: PositionSnapshotRow,
  cards: readonly TradeCardRow[],
  orders: readonly OrderRow[],
): PositionPlan | null {
  if (
    position.currency !== "USD" ||
    !position.instrument_ticker.endsWith("_US_EQ")
  ) {
    return null;
  }
  const candidates = cards.filter(
    (card) =>
      card.environment === position.environment &&
      card.ticker.toUpperCase() === position.ticker.toUpperCase() &&
      card.side === "buy" &&
      ["entry_filled", "protected"].includes(card.status),
  );
  if (candidates.length !== 1) {
    return null;
  }
  const card = candidates[0]!;
  const entries = orders.filter(
    (order) =>
      order.card_id === card.id &&
      order.order_type === "entry" &&
      order.side === "buy" &&
      order.status === "filled",
  );
  if (entries.length !== 1) {
    return null;
  }
  const entry = entries[0]!;
  const fill = entry.fill_price;
  const filledAt =
    entry.filled_at === null ? Number.NaN : Date.parse(entry.filled_at);
  const snapshotAt = Date.parse(position.as_of);
  // The broker's average price can be rounded to cents.
  const priceTolerance = 0.01 + 1e-8;
  if (
    fill === null ||
    !Number.isFinite(fill) ||
    fill <= 0 ||
    !Number.isFinite(entry.quantity) ||
    entry.quantity <= 0 ||
    !Number.isFinite(position.quantity) ||
    Math.abs(entry.quantity - position.quantity) > 1e-8 ||
    !Number.isFinite(position.average_price) ||
    Math.abs(position.average_price - fill) > priceTolerance ||
    !Number.isFinite(filledAt) ||
    !Number.isFinite(snapshotAt) ||
    filledAt > snapshotAt
  ) {
    return null;
  }

  const target =
    card.target_price !== null &&
    Number.isFinite(card.target_price) &&
    card.target_price > 0
      ? card.target_price
      : null;
  const fx = position.gbp_usd;
  const targetProfit =
    target === null ? null : (target - fill) * entry.quantity;
  return {
    limitPrice: card.limit_price,
    fillPrice: fill,
    stopPrice: card.stop_price,
    targetPrice: target,
    maxLossGbp: card.max_loss_gbp,
    targetProfitGbp:
      targetProfit !== null &&
      typeof fx === "number" &&
      Number.isFinite(fx) &&
      fx > 0
        ? targetProfit / fx
        : null,
    targetProfitPct: target === null ? null : ((target - fill) / fill) * 100,
  };
}
