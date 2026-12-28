import {
  createLogger,
  type BotConfig,
  type BotRpcApi,
  type ExecutionIntentRow,
  type StopReplacementRow,
  type StopReplacementState,
  type StopRpcApi,
  type TradeCardRow,
  type TradingEnvironment,
} from "@t212/core";
import {
  T212ApiError,
  T212NetworkError,
  T212ResponseError,
  type T212Order,
  type T212Position,
  type Trading212Client,
} from "@t212/t212";
import type { AlpacaMarketData } from "./alpaca-market-data.js";
import { fingerprintStopChange } from "./card-service.js";
import type { CandidateCardService } from "./card-service.js";
import { calculateSteppedStop, hasStopBidBuffer } from "./dynamic-stop.js";
import { filledQuantity, normalizedStatus } from "./execution-service.js";
import type { PackBridge } from "./pack-bridge.js";
import { formatNewYorkTime } from "./scheduler.js";

const logger = createLogger();
const claimDataRetryMs = 30_000;
const cancellationRetryMs = 5_000;
const cancellationAlertMs = 15_000;
const reconcileIntervalMs = 10_000;
const reconcileGiveUpMs = 60_000;
const lockedStates = new Set<StopReplacementState>([
  "claimed",
  "cancelling",
  "cancelled",
  "submitting_new",
  "submitting_restore",
]);

type StopRpc = StopRpcApi &
  Pick<
    BotRpcApi,
    | "getExecutionCards"
    | "getExecutionIntents"
    | "getKillSwitch"
    | "haltDay"
    | "logEvent"
    | "recordOrder"
  >;

type StopBroker = Pick<
  Trading212Client,
  | "cancelOrder"
  | "getInstruments"
  | "getOrderById"
  | "getOrderHistory"
  | "getPendingOrders"
  | "getPositions"
  | "placeStopOrder"
  | "toT212Ticker"
>;

type StopCards = Pick<
  CandidateCardService,
  "createExitCard" | "notifyAlert" | "notifyApproval"
>;

export interface LockedPositions {
  parentCardIds: Set<string>;
  tickers: Set<string>;
}

export class StopReplacementService {
  #proposing = false;
  readonly #lastCancelAt = new Map<string, number>();
  readonly #lastReconcileAt = new Map<string, number>();
  readonly #alerted = new Set<string>();

  constructor(
    readonly rpc: StopRpc,
    readonly broker: StopBroker,
    readonly market: Pick<AlpacaMarketData, "latest" | "latestQuote">,
    readonly pack: Pick<PackBridge, "marketClock">,
    readonly cards: StopCards,
    readonly config: BotConfig,
    readonly environment: TradingEnvironment,
  ) {}

  /** Advances approved stop changes. Runs even when new proposals are disabled. */
  async tick(now = new Date()): Promise<LockedPositions> {
    const locked: LockedPositions = {
      parentCardIds: new Set(),
      tickers: new Set(),
    };
    const rows = await this.rpc.getStopReplacements(this.environment);
    if (rows.length > 0) {
      await this.broker.getInstruments();
    }
    for (const row of rows) {
      if (lockedStates.has(row.state)) {
        lock(locked, row);
      }
      try {
        if (row.state === "proposed") {
          await this.#claim(row, locked, now);
        } else if (row.state === "claimed") {
          await this.#cancelOldStop(row, now);
        } else if (row.state === "cancelling") {
          await this.#confirmCancellation(row, now);
        } else if (row.state === "cancelled") {
          await this.#replace(row, now);
        } else if (
          row.state === "submitting_new" ||
          row.state === "submitting_restore"
        ) {
          await this.#reconcile(row, now);
        } else if (row.state === "unprotected") {
          await this.#followUp(row, now);
        }
      } catch (error) {
        const message = errorMessage(error);
        logger.error(
          { replacementId: row.id, ticker: row.ticker, error: message },
          "Stop replacement step failed",
        );
        await this.#alertOnce(
          `${row.id}:${message}`,
          "Stop change needs attention",
          `${row.ticker}: ${message}`,
        );
      }
    }
    return locked;
  }

  /** Emails an approval card when a protected position reaches a new level. */
  async propose(now = new Date()): Promise<void> {
    const { enabled, stepPercent } = this.config.dynamicStop;
    if (this.#proposing || !enabled || this.environment !== "demo") {
      return;
    }
    this.#proposing = true;
    try {
      if (await this.rpc.getKillSwitch()) {
        return;
      }
      const cards = await this.rpc.getExecutionCards(this.environment);
      const exiting = new Set(
        cards
          .filter(
            (card) =>
              card.side === "sell" &&
              (card.status === "approved" || card.status === "executing"),
          )
          .map((card) => card.ticker),
      );
      const parents = cards.filter(
        (card) =>
          card.side === "buy" &&
          card.status === "protected" &&
          card.target_price !== null &&
          !exiting.has(card.ticker),
      );
      if (parents.length === 0) {
        return;
      }
      const clock = await this.pack.marketClock(
        formatNewYorkTime(now),
        process.cwd(),
      );
      if (!clock.calendar_known || !clock.open) {
        return;
      }
      await this.broker.getInstruments();
      const [intents, pending, positions] = await Promise.all([
        this.rpc.getExecutionIntents(),
        this.broker.getPendingOrders(),
        this.broker.getPositions(),
      ]);
      for (const card of parents) {
        try {
          await this.#proposeFor(
            card,
            intents,
            pending,
            positions,
            stepPercent,
          );
        } catch (error) {
          const key = `${card.id}:${errorMessage(error)}`;
          if (!this.#alerted.has(key)) {
            this.#alerted.add(key);
            logger.warn(
              { ticker: card.ticker, error: errorMessage(error) },
              "Dynamic stop was not proposed",
            );
          }
        }
      }
    } finally {
      this.#proposing = false;
    }
  }

  async #proposeFor(
    card: TradeCardRow,
    intents: readonly ExecutionIntentRow[],
    pending: readonly T212Order[],
    positions: readonly T212Position[],
    stepPercent: number,
  ): Promise<void> {
    const intent = intents.find(
      (item) => item.card_id === card.id && item.order_type === "stop",
    );
    if (
      intent === undefined ||
      intent.status !== "submitted" ||
      intent.broker_order_id === null ||
      intent.stop_price === null ||
      card.target_price === null
    ) {
      return;
    }
    const ticker = this.broker.toT212Ticker(card.ticker);
    const position = findPosition(positions, ticker);
    if (
      position === undefined ||
      position.quantity < intent.quantity ||
      !pending.some(
        (order) =>
          String(order.id) === intent.broker_order_id &&
          isWorkingStop(order, ticker, intent.quantity, intent.stop_price!),
      )
    ) {
      return;
    }

    // Trading 212's average price is in the instrument currency.
    const fillPrice = position.averagePricePaid;
    const snapshot = await this.market.latest(card.ticker);
    const step = calculateSteppedStop({
      fillPrice,
      currentTradePrice: snapshot.tradePrice,
      currentStopPrice: intent.stop_price,
      targetPrice: card.target_price,
      stepPercent,
    });
    if (step === null) {
      return;
    }
    const stopPrice = roundDownToTick(step.stopPrice);
    if (
      stopPrice <= intent.stop_price ||
      !hasStopBidBuffer(snapshot.bid, stopPrice)
    ) {
      return;
    }

    const level = Number((step.triggerLevel * stepPercent).toFixed(4));
    const [cardId] = await this.rpc.createStopChangeCard({
      p_environment: this.environment,
      p_parent_card_id: card.id,
      p_quantity: intent.quantity,
      p_reference_price: snapshot.tradePrice,
      p_old_stop_price: intent.stop_price,
      p_new_stop_price: stopPrice,
      p_old_broker_order_id: intent.broker_order_id,
      p_setup_name: `stop-raise-L${level}-${card.id.slice(0, 8)}`,
      p_fingerprint: fingerprintStopChange({
        ticker: card.ticker,
        quantity: intent.quantity,
        newStopPrice: stopPrice,
        oldStopPrice: intent.stop_price,
        oldBrokerOrderId: intent.broker_order_id,
        parentCardId: card.id,
        targetPrice: card.target_price,
      }),
      p_stop_change: {
        fill_price: fillPrice,
        step_percent: stepPercent,
        trigger_percent: level,
        bid: snapshot.bid,
        ask: snapshot.ask,
        trade_price: snapshot.tradePrice,
        quote_time: snapshot.quoteTime,
        trade_time: snapshot.tradeTime,
      },
    });
    if (cardId !== undefined) {
      await this.cards.notifyApproval(cardId);
    }
  }

  async #claim(
    row: StopReplacementRow,
    locked: LockedPositions,
    now: Date,
  ): Promise<void> {
    const [claimed] = await this.rpc.claimStopReplacement(row.id);
    if (claimed === undefined) {
      return;
    }
    if (claimed.state === "aborted") {
      await this.cards.notifyAlert(
        "Stop change not applied",
        `${row.ticker}: ${claimed.error_message ?? "The approval is no longer valid."} The existing stop was not touched.`,
      );
      return;
    }
    lock(locked, row);
    await this.#cancelOldStop(
      { ...row, ...claimed, card_status: "executing" },
      now,
    );
  }

  async #cancelOldStop(row: StopReplacementRow, now: Date): Promise<void> {
    const abort = async (reason: string): Promise<void> => {
      await this.rpc.finishStopReplacement(
        row.id,
        "claimed",
        "aborted",
        null,
        reason,
      );
      await this.cards.notifyAlert(
        "Stop change not applied",
        `${row.ticker}: ${reason} The existing stop at ${row.old_stop_price} was not touched.`,
      );
    };

    if (
      row.card_expires_at === null ||
      Date.parse(row.card_expires_at) <= now.getTime()
    ) {
      return abort("The approval expired before it could be applied.");
    }
    if (
      row.target_price === null ||
      fingerprintStopChange({
        ticker: row.ticker,
        quantity: row.quantity,
        newStopPrice: row.new_stop_price,
        oldStopPrice: row.old_stop_price,
        oldBrokerOrderId: row.old_broker_order_id,
        parentCardId: row.parent_card_id,
        targetPrice: row.target_price,
      }) !== row.card_fingerprint
    ) {
      return abort("The approval no longer matches the stop change.");
    }
    if (await this.rpc.getKillSwitch()) {
      return abort("The kill switch is enabled.");
    }
    const clock = await this.pack.marketClock(
      formatNewYorkTime(now),
      process.cwd(),
    );
    if (!clock.calendar_known || !clock.open) {
      return abort("The market is not open.");
    }

    const ticker = this.broker.toT212Ticker(row.ticker);
    const [pending, positions] = await Promise.all([
      this.broker.getPendingOrders(),
      this.broker.getPositions(),
    ]);
    const oldId = Number(row.old_broker_order_id);
    const oldStop = pending.find((order) => order.id === oldId);
    if (
      oldStop === undefined ||
      !isWorkingStop(oldStop, ticker, row.quantity, row.old_stop_price)
    ) {
      return abort("The existing stop order has changed or started to fill.");
    }
    const position = findPosition(positions, ticker);
    if (position === undefined || position.quantity < row.quantity) {
      return abort("The position is smaller than the approved quantity.");
    }

    let snapshot;
    try {
      snapshot = await this.market.latest(row.ticker);
    } catch (error) {
      // The old stop is still working, so briefly wait for fresh data.
      if (now.getTime() - Date.parse(row.updated_at) < claimDataRetryMs) {
        return;
      }
      return abort(errorMessage(error));
    }
    if (snapshot.tradePrice >= row.target_price) {
      return abort("The price has reached the target.");
    }
    if (!hasStopBidBuffer(snapshot.bid, row.new_stop_price)) {
      return abort(
        `The bid ${snapshot.bid} is too close to the new stop ${row.new_stop_price}.`,
      );
    }

    await this.rpc.advanceStopReplacement(row.id, "claimed", "cancelling");
    this.#lastCancelAt.set(row.id, now.getTime());
    await this.#cancel(oldId);
  }

  async #cancel(orderId: number): Promise<void> {
    try {
      await this.broker.cancelOrder(orderId);
    } catch (error) {
      if (!(error instanceof T212ApiError && error.status === 404)) {
        throw error;
      }
    }
  }

  async #confirmCancellation(
    row: StopReplacementRow,
    now: Date,
  ): Promise<void> {
    const ticker = this.broker.toT212Ticker(row.ticker);
    const oldId = Number(row.old_broker_order_id);
    const order = await this.#findOrder(oldId, ticker);
    const age = now.getTime() - Date.parse(row.updated_at);
    const status =
      order === undefined ? undefined : normalizedStatus(order.status);

    if (order === undefined || status === "pending") {
      if (
        order !== undefined &&
        order.status.toUpperCase() !== "CANCELLING" &&
        now.getTime() - (this.#lastCancelAt.get(row.id) ?? 0) >=
          cancellationRetryMs
      ) {
        this.#lastCancelAt.set(row.id, now.getTime());
        await this.#cancel(oldId);
      }
      if (age >= cancellationAlertMs) {
        await this.#alertOnce(
          `${row.id}:cancel`,
          "Stop cancellation unconfirmed",
          `${row.ticker}: Trading 212 has not confirmed cancellation of stop ${oldId}. Exits for this ticker are on hold; check Trading 212.`,
        );
      }
      return;
    }

    const filled = filledQuantity(
      order,
      status === "filled" ? row.quantity : 0,
    );
    if (filled > 0) {
      await this.rpc.recordOrder({
        p_card_id: row.parent_card_id,
        p_broker_order_id: row.old_broker_order_id,
        p_order_type: "stop",
        p_status: "filled",
        p_side: "sell",
        p_quantity: filled,
        p_fill_price: await this.#fillPrice(order, ticker, filled),
      });
      if (filled >= row.quantity) {
        await this.rpc.finishStopReplacement(
          row.id,
          "cancelling",
          "stop_filled",
          null,
          "The old stop filled before it could be cancelled.",
        );
        await this.cards.notifyAlert(
          "Stop filled during stop change",
          `${row.ticker}: the old stop sold the position, so no new stop was placed.`,
        );
        return;
      }
      await this.#giveUp(
        row,
        `The old stop partly filled (${filled} of ${row.quantity}).`,
      );
      return;
    }
    if (status !== "cancelled") {
      await this.#giveUp(
        row,
        `The old stop has the unexpected status ${order.status}.`,
      );
      return;
    }
    const [next] = await this.rpc.advanceStopReplacement(
      row.id,
      "cancelling",
      "cancelled",
    );
    await this.#replace({ ...row, ...next! }, now);
  }

  async #replace(row: StopReplacementRow, now: Date): Promise<void> {
    const waiting =
      now.getTime() - Date.parse(row.updated_at) < cancellationAlertMs;
    const ticker = this.broker.toT212Ticker(row.ticker);
    const position = findPosition(await this.broker.getPositions(), ticker);
    if ((position?.quantityAvailableForTrading ?? 0) < row.quantity) {
      if (waiting) {
        return;
      }
      return this.#giveUp(row, "The shares were not released for a new stop.");
    }
    let bid: number;
    try {
      bid = (await this.market.latestQuote(row.ticker)).bid;
    } catch (error) {
      if (waiting) {
        return;
      }
      return this.#giveUp(row, errorMessage(error));
    }
    if (hasStopBidBuffer(bid, row.new_stop_price)) {
      return this.#submit(row, "submitting_new", now);
    }
    if (hasStopBidBuffer(bid, row.old_stop_price)) {
      return this.#submit(row, "submitting_restore", now);
    }
    return this.#giveUp(row, `The bid ${bid} is too close to either stop.`);
  }

  async #submit(
    row: StopReplacementRow,
    state: "submitting_new" | "submitting_restore",
    now: Date,
  ): Promise<void> {
    const stopPrice =
      state === "submitting_new" ? row.new_stop_price : row.old_stop_price;
    const ticker = this.broker.toT212Ticker(row.ticker);
    // Persisted before the broker call, so a restart reconciles and never resends.
    const [submitting] = await this.rpc.advanceStopReplacement(
      row.id,
      row.state,
      state,
    );
    const current = { ...row, ...submitting! };
    let order: T212Order;
    try {
      order = await this.broker.placeStopOrder({
        ticker,
        quantity: -row.quantity,
        stopPrice,
        timeValidity: "DAY",
      });
    } catch (error) {
      if (isAmbiguous(error)) {
        await this.rpc.advanceStopReplacement(
          row.id,
          state,
          state,
          errorMessage(error),
        );
        await this.#alertOnce(
          `${row.id}:ambiguous:${state}`,
          "Stop submission uncertain",
          `${row.ticker}: Trading 212 did not confirm the stop at ${stopPrice}. It will be reconciled, not resent.`,
        );
        return;
      }
      return this.#rejected(current, errorMessage(error), now);
    }
    await this.#settle(current, order, now);
  }

  async #settle(
    row: StopReplacementRow,
    order: T212Order,
    now: Date,
  ): Promise<void> {
    const status = normalizedStatus(order.status);
    if (
      status === "rejected" ||
      (status === "cancelled" && filledQuantity(order) === 0)
    ) {
      return this.#rejected(
        row,
        `Trading 212 returned status ${order.status}.`,
        now,
      );
    }
    const restored = row.state === "submitting_restore";
    // A stop that already filled is recorded by the execution service next.
    await this.rpc.finishStopReplacement(
      row.id,
      row.state,
      restored ? "restored" : "completed",
      String(order.id),
    );
    await this.cards.notifyAlert(
      restored ? "Old stop restored" : "Stop raised",
      restored
        ? `${row.ticker}: the new stop could not be placed. The stop at ${row.old_stop_price} is active again.`
        : `${row.ticker}: the stop moved from ${row.old_stop_price} to ${row.new_stop_price}.`,
    );
  }

  async #rejected(
    row: StopReplacementRow,
    reason: string,
    now: Date,
  ): Promise<void> {
    if (row.state === "submitting_new") {
      let bid: number | undefined;
      try {
        bid = (await this.market.latestQuote(row.ticker)).bid;
      } catch (error) {
        logger.error(
          { ticker: row.ticker, error: errorMessage(error) },
          "No quote for stop restoration",
        );
      }
      if (bid !== undefined && hasStopBidBuffer(bid, row.old_stop_price)) {
        return this.#submit(row, "submitting_restore", now);
      }
    }
    return this.#giveUp(row, `The stop was rejected: ${reason}`);
  }

  async #reconcile(row: StopReplacementRow, now: Date): Promise<void> {
    if (
      now.getTime() - (this.#lastReconcileAt.get(row.id) ?? 0) <
      reconcileIntervalMs
    ) {
      return;
    }
    this.#lastReconcileAt.set(row.id, now.getTime());
    const stopPrice =
      row.state === "submitting_new" ? row.new_stop_price : row.old_stop_price;
    const ticker = this.broker.toT212Ticker(row.ticker);
    const [pending, history] = await Promise.all([
      this.broker.getPendingOrders(),
      this.broker.getOrderHistory(ticker, 50),
    ]);
    const earliest = Date.parse(row.updated_at) - 30_000;
    const matches = new Map<number, T212Order>();
    for (const order of [...pending, ...history.map((item) => item.order)]) {
      if (
        String(order.id) !== row.old_broker_order_id &&
        order.createdAt !== undefined &&
        Date.parse(order.createdAt) >= earliest &&
        order.ticker.toUpperCase() === ticker &&
        order.side === "SELL" &&
        order.type.toUpperCase().includes("STOP") &&
        Math.abs(order.quantity) === row.quantity &&
        order.stopPrice === stopPrice
      ) {
        matches.set(order.id, order);
      }
    }
    const [match, ...others] = matches.values();
    if (match !== undefined && others.length === 0) {
      return this.#settle(row, match, now);
    }
    const sellPending = pending.some(
      (order) => order.ticker.toUpperCase() === ticker && order.side === "SELL",
    );
    if (match === undefined && !sellPending) {
      const position = findPosition(await this.broker.getPositions(), ticker);
      if (
        position === undefined ||
        now.getTime() - Date.parse(row.updated_at) >= reconcileGiveUpMs
      ) {
        return this.#giveUp(
          row,
          "The stop submission could not be confirmed. Check Trading 212 for a stray order.",
        );
      }
    }
    await this.#alertOnce(
      `${row.id}:unreconciled`,
      "Stop submission unconfirmed",
      `${row.ticker}: the stop at ${stopPrice} is not confirmed. Exits for this ticker are on hold; check Trading 212.`,
    );
  }

  async #giveUp(row: StopReplacementRow, reason: string): Promise<void> {
    const [finished] = await this.rpc.finishStopReplacement(
      row.id,
      row.state,
      "unprotected",
      null,
      reason,
    );
    await this.#followUp({ ...row, ...finished! }, new Date());
  }

  // Retried every tick until the emergency sell card has been offered.
  async #followUp(row: StopReplacementRow, now: Date): Promise<void> {
    const reason = `${row.ticker} has no confirmed protective stop. ${row.error_message ?? ""}`;
    await this.rpc.haltDay(
      formatNewYorkTime(now).slice(0, 10),
      this.environment,
      reason,
    );
    await this.#alertOnce(
      `${row.id}:unprotected`,
      "Position unprotected",
      reason,
    );
    const ticker = this.broker.toT212Ticker(row.ticker);
    const position = findPosition(await this.broker.getPositions(), ticker);
    if (position !== undefined && position.quantity > 0) {
      if (position.quantityAvailableForTrading <= 0) {
        return;
      }
      await this.cards.createExitCard({
        ticker: row.ticker,
        quantity: position.quantityAvailableForTrading,
        referencePrice: position.currentPrice,
        setupName: `emergency-exit-${row.id.slice(0, 8)}`,
        reason,
        position,
      });
    }
    await this.rpc.completeStopFollowup(row.id);
  }

  async #findOrder(id: number, ticker: string): Promise<T212Order | undefined> {
    const pending = await this.broker.getPendingOrders();
    const found = pending.find((order) => order.id === id);
    if (found !== undefined) {
      return found;
    }
    try {
      return await this.broker.getOrderById(id);
    } catch (error) {
      if (!(error instanceof T212ApiError && error.status === 404)) {
        throw error;
      }
      const history = await this.broker.getOrderHistory(ticker, 50);
      return history.find((item) => item.order.id === id)?.order;
    }
  }

  async #fillPrice(
    order: T212Order,
    ticker: string,
    quantity: number,
  ): Promise<number> {
    const value = Math.abs(order.filledValue ?? 0) / quantity;
    if (value > 0) {
      return value;
    }
    const history = await this.broker.getOrderHistory(ticker, 50);
    const price = history.find(
      (item) => item.order.id === order.id && item.fill != null,
    )?.fill?.price;
    if (price === undefined || price <= 0) {
      throw new Error(`No confirmed fill price for order ${order.id}.`);
    }
    return price;
  }

  async #alertOnce(
    key: string,
    subject: string,
    message: string,
  ): Promise<void> {
    if (this.#alerted.has(key)) {
      return;
    }
    try {
      await this.cards.notifyAlert(subject, message);
      this.#alerted.add(key);
      await this.rpc.logEvent(
        "stop_replacement.alert",
        this.environment,
        null,
        { subject, message },
      );
    } catch (error) {
      logger.error(
        { error: errorMessage(error), subject },
        "Stop replacement alert failed",
      );
    }
  }
}

function lock(locked: LockedPositions, row: StopReplacementRow): void {
  locked.parentCardIds.add(row.parent_card_id);
  locked.tickers.add(row.ticker.toUpperCase());
}

function findPosition(
  positions: readonly T212Position[],
  ticker: string,
): T212Position | undefined {
  return positions.find(
    (item) => item.instrument.ticker.toUpperCase() === ticker,
  );
}

function isWorkingStop(
  order: T212Order,
  ticker: string,
  quantity: number,
  stopPrice: number,
): boolean {
  return (
    order.ticker.toUpperCase() === ticker &&
    order.side === "SELL" &&
    order.type.toUpperCase().includes("STOP") &&
    normalizedStatus(order.status) === "pending" &&
    order.status.toUpperCase() !== "CANCELLING" &&
    Math.abs(order.quantity) === quantity &&
    order.stopPrice === stopPrice &&
    filledQuantity(order) === 0
  );
}

function isAmbiguous(error: unknown): boolean {
  return (
    error instanceof T212NetworkError ||
    error instanceof T212ResponseError ||
    !(error instanceof T212ApiError) ||
    error.status === 408 ||
    error.status >= 500
  );
}

// Rounds towards the looser stop: cents, or four decimals below $1.
export function roundDownToTick(price: number): number {
  const factor = price >= 1 ? 100 : 10_000;
  return Math.floor(Number((price * factor).toFixed(6))) / factor;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
