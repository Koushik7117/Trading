import {
  createLogger,
  SupabaseRpcError,
  type BotConfig,
  type ExecutionIntentRow,
  type TradeCardRow,
  type TradingEnvironment,
  type BotRpcApi,
} from "@t212/core";
import {
  T212ApiError,
  T212NetworkError,
  T212ResponseError,
  type T212Order,
  type Trading212Client,
} from "@t212/t212";
import { fingerprintOrder } from "./card-service.js";
import type { CandidateCardService } from "./card-service.js";
import type { PackBridge } from "./pack-bridge.js";
import { formatNewYorkTime } from "./scheduler.js";
import type { StopReplacementService } from "./stop-replacement-service.js";

const logger = createLogger();
const maximumQuoteAgeMs = 120_000;
const quoteFutureToleranceMs = 30_000;
const stopPreparationRetryMs = 30_000;
const cancellationRetryMs = 5_000;
const cancellationAlertMs = 15_000;

type ExecutionRpc = Pick<
  BotRpcApi,
  | "beginExecutionIntent"
  | "claimApprovedCard"
  | "failTradeCard"
  | "getDayState"
  | "getExecutionCards"
  | "getExecutionIntents"
  | "getKillSwitch"
  | "getSafetyChecks"
  | "getOrders"
  | "haltDay"
  | "logEvent"
  | "recordOrder"
  | "updateExecutionIntent"
>;

type ExecutionBroker = Pick<
  Trading212Client,
  | "cancelOrder"
  | "getInstruments"
  | "getOrderById"
  | "getOrderHistory"
  | "getPendingOrders"
  | "getPositions"
  | "placeLimitOrder"
  | "placeMarketOrder"
  | "placeStopOrder"
  | "toT212Ticker"
>;

type ExitCardService = Pick<
  CandidateCardService,
  "createExitCard" | "notifyAlert"
>;

type QuoteProvider = Pick<PackBridge, "marketClock" | "quote">;

export class ExecutionService {
  #running = false;
  #bypassSafetyChecks = false;
  readonly #cancelRequested = new Map<string, number>();
  readonly #stopPreparationRetryAt = new Map<string, number>();
  readonly #intentionalStopCancellations = new Set<number>();
  readonly #exitCancellationStartedAt = new Map<string, number>();
  #pendingHalt: { tradeDate: string; reason: string } | undefined;
  readonly #alertedErrors = new Set<string>();
  readonly #unknownHandled = new Set<string>();
  readonly #completedSafetyFailures = new Set<string>();

  constructor(
    readonly rpc: ExecutionRpc,
    readonly broker: ExecutionBroker,
    readonly pack: QuoteProvider,
    readonly cards: ExitCardService,
    readonly config: BotConfig,
    readonly environment: TradingEnvironment,
    readonly stops?: Pick<StopReplacementService, "tick">,
  ) {}

  async tick(now = new Date()): Promise<void> {
    if (this.#running) {
      return;
    }
    this.#running = true;
    try {
      await this.#retryPendingHalt();
      this.#bypassSafetyChecks = !(await this.rpc.getSafetyChecks());
      // Stop replacements run first; their positions are locked for this tick.
      const locked = await this.stops?.tick(now);
      const cards = await this.rpc.getExecutionCards(this.environment);
      const intents = await this.rpc.getExecutionIntents();
      const intentsByCard = groupIntents(intents);
      if (cards.length > 0) {
        await this.broker.getInstruments();
      }

      const preparingExitTickers = new Set(
        cards
          .filter((card) => card.side === "sell" && card.status === "executing")
          .map((card) => card.ticker.toUpperCase()),
      );
      const errors: unknown[] = [];
      for (const card of cards) {
        if (
          errors.length > 0 &&
          !this.#bypassSafetyChecks &&
          card.status === "approved" &&
          card.side === "buy"
        ) {
          continue;
        }
        if (
          preparingExitTickers.has(card.ticker.toUpperCase()) &&
          (card.status === "protected" ||
            (card.status === "entry_filled" &&
              !(intentsByCard.get(card.id) ?? []).some(
                (intent) => intent.order_type === "stop",
              )))
        ) {
          continue;
        }
        if (locked?.parentCardIds.has(card.id) === true) {
          continue;
        }
        try {
          const cardIntents = intentsByCard.get(card.id) ?? [];
          if (
            card.status === "approved" &&
            card.side === "sell" &&
            locked?.tickers.has(card.ticker.toUpperCase()) === true
          ) {
            await this.#alertExitOnHold(card);
            continue;
          }
          if (card.status === "approved") {
            if (cardIntents.length > 0) {
              await this.#failClosed(
                card,
                "An approved card already has an execution intent.",
                now,
              );
              continue;
            }
            await this.#executeApproved(card, now);
            continue;
          }

          if (card.status === "executing") {
            const intent = findIntent(cardIntents, "entry", "exit");
            if (intent === null) {
              if (card.side === "sell" || this.#bypassSafetyChecks) {
                await this.#executeClaimed(card, now);
                continue;
              }
              await this.#failClosed(
                card,
                "An executing card has no durable order intent.",
                now,
              );
              continue;
            }
            await this.#resumeIntent(card, intent, now);
            continue;
          }

          if (card.status === "entry_filled") {
            const stopIntent = findIntent(cardIntents, "stop");
            if (stopIntent === null) {
              await this.#placeProtectiveStop(card, now);
            } else {
              await this.#resumeIntent(card, stopIntent, now);
            }
            continue;
          }

          if (card.status === "protected") {
            const stopIntent = findIntent(cardIntents, "stop");
            if (stopIntent === null) {
              await this.#failClosed(
                card,
                "A protected card has no stop-order intent.",
                now,
              );
            } else {
              await this.#resumeIntent(card, stopIntent, now);
            }
          }
        } catch (error) {
          logger.error(
            { cardId: card.id, error: errorMessage(error) },
            "Execution card failed",
          );
          errors.push(error);
          await this.#handleUnexpectedError(error, now);
        }
      }
      if (errors.length === 1) {
        throw errors[0];
      }
      if (errors.length > 1) {
        throw new AggregateError(
          errors,
          `Multiple execution cards failed: ${errors.map(errorMessage).join("; ")}`,
        );
      }
    } catch (error) {
      await this.#handleUnexpectedError(error, now);
      throw error;
    } finally {
      this.#running = false;
    }
  }

  async #alertExitOnHold(card: TradeCardRow): Promise<void> {
    const key = `exit-on-hold:${card.id}`;
    if (this.#alertedErrors.has(key)) {
      return;
    }
    await this.cards.notifyAlert(
      "Sell card on hold",
      `${card.ticker}: a stop replacement is in progress. The approved sell will run afterwards if it has not expired.`,
    );
    this.#alertedErrors.add(key);
  }

  async #executeApproved(card: TradeCardRow, now: Date): Promise<void> {
    const failure = await this.#preflight(card, now);
    if (failure !== null) {
      await this.#failClosed(card, failure, now);
      return;
    }

    let claimedRows: TradeCardRow[];
    try {
      claimedRows = await this.rpc.claimApprovedCard(
        card.id,
        this.config.risk.maxTradesPerDay,
      );
    } catch (error) {
      if (
        error instanceof SupabaseRpcError &&
        error.code === "55000" &&
        error.message.includes("daily entry-trade limit")
      ) {
        await this.#failClosed(
          card,
          "The daily entry-trade limit has been reached.",
          now,
        );
        return;
      }
      throw error;
    }
    const claimed = claimedRows[0];
    if (claimed === undefined) {
      throw new Error(`Claim RPC returned no card for ${card.id}.`);
    }
    if (claimed.status !== "executing") {
      return;
    }

    await this.#executeClaimed(claimed, now);
  }

  async #executeClaimed(card: TradeCardRow, now: Date): Promise<void> {
    if (card.side === "sell") {
      if (
        card.expires_at === null ||
        !Number.isFinite(Date.parse(card.expires_at)) ||
        Date.parse(card.expires_at) <= now.getTime()
      ) {
        this.#exitCancellationStartedAt.delete(card.id);
        await this.#failClosed(
          card,
          "The approved exit expired during preparation. Review the position and protective stop before approving a new exit.",
          now,
        );
        return;
      }
      if (!this.#exitCancellationStartedAt.has(card.id)) {
        this.#exitCancellationStartedAt.set(card.id, now.getTime());
      }
      if (!(await this.#cancelProtectiveStops(card, now))) {
        return;
      }
      const ticker = this.broker.toT212Ticker(card.ticker);
      const positions = await this.broker.getPositions();
      const position = positions.find(
        (item) => item.instrument.ticker.toUpperCase() === ticker,
      );
      if (
        position === undefined ||
        card.quantity > position.quantityAvailableForTrading
      ) {
        await this.#waitForExit(
          card,
          "The position is not yet available for the approved exit after protective stop reconciliation.",
          now,
        );
        return;
      }
      this.#exitCancellationStartedAt.delete(card.id);
    }

    const kind = card.side === "buy" ? card.entry_type : "market";
    const intentRows = await this.rpc.beginExecutionIntent({
      p_card_id: card.id,
      p_order_type: card.side === "buy" ? "entry" : "exit",
      p_ticker: this.broker.toT212Ticker(card.ticker),
      p_side: card.side,
      p_quantity: card.quantity,
      p_order_kind: kind,
      p_limit_price: kind === "limit" ? card.limit_price : null,
      p_stop_price: null,
    });
    const intent = intentRows[0];
    if (intent === undefined) {
      throw new Error(`Intent RPC returned no intent for card ${card.id}.`);
    }

    let order: T212Order;
    try {
      const ticker = this.broker.toT212Ticker(intent.ticker);
      const quantity =
        intent.side === "sell" ? -intent.quantity : intent.quantity;
      order =
        kind === "limit"
          ? await this.broker.placeLimitOrder({
              ticker,
              quantity,
              limitPrice: requiredPositive(intent.limit_price, "limit price"),
              timeValidity: "DAY",
            })
          : await this.broker.placeMarketOrder({ ticker, quantity });
    } catch (error) {
      await this.#handleSubmissionError(card, intent, error, now);
      return;
    }

    const submitted = await this.#markSubmitted(intent, order.id);
    await this.#processOrder(card, submitted, order, now);
  }

  async #preflight(card: TradeCardRow, now: Date): Promise<string | null> {
    if (this.#bypassSafetyChecks) {
      return null;
    }
    const expiresAt =
      card.expires_at === null ? Number.NaN : Date.parse(card.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= now.getTime()) {
      return "The approval card has expired.";
    }
    if (card.environment !== this.environment) {
      return "The approved card environment does not match this worker.";
    }
    if (
      !["buy", "sell"].includes(card.side) ||
      !["market", "limit"].includes(card.entry_type)
    ) {
      return "The approved card has an unsupported side or order type.";
    }
    const fingerprint = fingerprintOrder({
      ticker: card.ticker.toUpperCase(),
      side: card.side as "buy" | "sell",
      quantity: card.quantity,
      entryType: card.entry_type as "market" | "limit",
      limitPrice: card.limit_price,
      stopPrice: card.stop_price,
      targetPrice: card.target_price,
    });
    if (fingerprint !== card.fingerprint) {
      return "The approved card fingerprint no longer matches its order fields.";
    }
    if (
      !Number.isFinite(card.quantity) ||
      card.quantity <= 0 ||
      !Number.isFinite(card.reference_price) ||
      card.reference_price <= 0
    ) {
      return "The approved card contains invalid order values.";
    }
    if (
      this.environment === "live" &&
      card.side === "buy" &&
      card.quantity > this.config.risk.maxSharesPerTrade
    ) {
      return `The live first-week share cap is ${this.config.risk.maxSharesPerTrade} shares per trade.`;
    }

    if (await this.rpc.getKillSwitch()) {
      return "The Supabase kill switch is enabled.";
    }
    const tradeDate = formatNewYorkTime(now).slice(0, 10);
    const dayRows = await this.rpc.getDayState(tradeDate, this.environment);
    const dayState = dayRows[0];
    if (
      dayState === undefined ||
      dayState.trade_date !== tradeDate ||
      dayState.environment !== this.environment
    ) {
      return "No daily equity baseline exists for this trading day.";
    }
    if (card.side === "buy") {
      if (dayState.halted) {
        return "The trading day is halted.";
      }
      const softLoss =
        (this.config.risk.dailyLossLimitGbp * this.config.risk.softLimitPct) /
        100;
      if (dayState.daily_pnl_gbp - dayState.committed_risk_gbp <= -softLoss) {
        return "The daily soft-loss threshold has been reached.";
      }
      if (card.stop_price === null || card.stop_price <= 0) {
        return "A buy card must have a positive protective-stop price.";
      }
    }

    const [existingOrders, existingIntents, brokerPending, activeCards] =
      await Promise.all([
        this.rpc.getOrders(null, 500, this.environment),
        this.rpc.getExecutionIntents(card.id),
        this.broker.getPendingOrders(),
        this.rpc.getExecutionCards(this.environment),
      ]);
    if (
      existingOrders.some((order) => order.card_id === card.id) ||
      existingIntents.length > 0
    ) {
      return "The approved card already has a broker-order ledger entry or intent.";
    }

    const ticker = this.broker.toT212Ticker(card.ticker);
    const activeCardIds = new Set(activeCards.map((candidate) => candidate.id));
    const allowedStopIds = new Set(
      existingOrders
        .filter(
          (order) =>
            order.order_type === "stop" &&
            order.status === "pending" &&
            order.side === "sell" &&
            activeCardIds.has(order.card_id),
        )
        .map((order) => order.broker_order_id),
    );
    const conflictingPending = brokerPending.find((order) => {
      if (order.ticker.toUpperCase() !== ticker) {
        return false;
      }
      const knownProtectiveStop =
        card.side === "sell" &&
        order.side === "SELL" &&
        order.type.toUpperCase().includes("STOP") &&
        allowedStopIds.has(String(order.id));
      return !knownProtectiveStop;
    });
    if (conflictingPending !== undefined) {
      return `A pending Trading 212 order already exists for ${card.ticker}.`;
    }

    const nyNow = formatNewYorkTime(now);
    const marketClock = await this.pack.marketClock(nyNow, process.cwd());
    if (!marketClock.calendar_known || !marketClock.open) {
      return `The NYSE is not open: ${marketClock.reason}.`;
    }
    const quoteResult = await this.pack.quote(
      [card.ticker, "GBPUSD=X"],
      nyNow,
      process.cwd(),
    );
    const quote = quoteResult.quotes[card.ticker];
    const fxRate = quoteResult.quotes["GBPUSD=X"]?.price;
    if (quote === undefined || fxRate === undefined || fxRate <= 0) {
      return `A fresh price or GBP/USD rate is unavailable: ${quoteResult.errors.join("; ")}`;
    }
    const quoteTime =
      quote.time === null || quote.time === undefined
        ? Number.NaN
        : Date.parse(quote.time);
    if (
      !Number.isFinite(quoteTime) ||
      now.getTime() - quoteTime > maximumQuoteAgeMs ||
      quoteTime - now.getTime() > quoteFutureToleranceMs
    ) {
      return "The latest market quote is missing a valid, fresh timestamp.";
    }
    const driftPct =
      (Math.abs(quote.price - card.reference_price) / card.reference_price) *
      100;
    if (driftPct > this.config.card.maxPriceDriftPct) {
      return `Price moved ${driftPct.toFixed(3)}%, beyond the allowed ${this.config.card.maxPriceDriftPct}% drift.`;
    }

    if (card.side === "buy") {
      if (card.stop_price === null || card.stop_price >= quote.price) {
        return "The protective stop must be below the current entry price.";
      }
      const maxLossGbp =
        (card.quantity * (quote.price - card.stop_price)) / fxRate;
      if (maxLossGbp > card.max_loss_gbp) {
        return "The current stop risk exceeds the approved maximum loss.";
      }
      const positionGbp = (card.quantity * quote.price) / fxRate;
      if (positionGbp > this.config.risk.maxPositionGbp) {
        return "The current position value exceeds the configured position cap.";
      }
    } else {
      const positions = await this.broker.getPositions();
      const position = positions.find(
        (item) => item.instrument.ticker.toUpperCase() === ticker,
      );
      if (position === undefined || card.quantity > position.quantity) {
        return "The sell quantity exceeds the available Trading 212 position.";
      }
    }

    return null;
  }

  async #resumeIntent(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    now: Date,
  ): Promise<void> {
    if (intent.status === "rejected") {
      return;
    }
    if (intent.status === "submitting" || intent.status === "unknown") {
      const alreadyUnknown = intent.status === "unknown";
      const matches = await this.#findMatchingOrders(intent, now);
      if (matches.length !== 1) {
        const reason =
          matches.length === 0
            ? "Could not reconcile an ambiguous broker-order submission."
            : "Multiple broker orders match an ambiguous submission.";
        if (!alreadyUnknown) {
          await this.#setIntentUnknown(intent, reason);
        }
        if (!this.#unknownHandled.has(intent.id)) {
          this.#unknownHandled.add(intent.id);
          await this.#safetyFailure(card, reason, now, false);
        }
        return;
      }
      intent = await this.#markSubmitted(intent, matches[0]!.id);
      await this.rpc.logEvent(
        "execution.intent_reconciled",
        this.environment,
        card.id,
        { broker_order_id: matches[0]!.id },
      );
    }
    if (intent.broker_order_id === null) {
      await this.#safetyFailure(
        card,
        "Submitted order intent has no broker order id.",
        now,
        intent.order_type === "stop",
      );
      return;
    }

    const order = await this.#getOrderSnapshot(intent);
    await this.#processOrder(card, intent, order, now);
  }

  async #processOrder(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    order: T212Order,
    now: Date,
  ): Promise<void> {
    const status = normalizedStatus(order.status);
    if (status === "pending") {
      const recorded = (
        await this.rpc.getOrders(card.id, 100, this.environment)
      ).some(
        (row) =>
          row.broker_order_id === String(order.id) && row.status === "pending",
      );
      if (!recorded) {
        await this.#recordOrder(card, intent, order, "pending");
      }
      if (
        intent.order_type !== "stop" &&
        now.getTime() - Date.parse(intent.created_at) >=
          this.config.order.executionTimeoutSeconds * 1000
      ) {
        await this.#requestCancellation(card, intent, order, now);
      }
      return;
    }

    if (
      status === "filled" ||
      (status === "cancelled" && filledQuantity(order) > 0)
    ) {
      const quantity = filledQuantity(order, intent.quantity);
      let fillPrice: number;
      try {
        fillPrice = await this.#fillPrice(
          order,
          this.broker.toT212Ticker(intent.ticker),
          quantity,
        );
      } catch (error) {
        await this.#safetyFailure(
          card,
          `The confirmed fill price could not be reconciled: ${errorMessage(error)}`,
          now,
          true,
        );
        throw error;
      }
      try {
        await this.#recordOrder(
          card,
          intent,
          order,
          "filled",
          quantity,
          fillPrice,
        );
      } catch (error) {
        if (intent.order_type === "entry") {
          await this.#safetyFailure(
            card,
            `The confirmed entry fill could not be recorded before stop placement: ${errorMessage(error)}`,
            now,
            true,
          );
        }
        throw error;
      }
      await this.#recordFillAudit(card, intent, order, quantity, fillPrice);
      await this.#afterFill(card, intent, order, now, quantity);
      if (status === "cancelled" && quantity < intent.quantity) {
        await this.rpc.logEvent(
          "execution.partial_fill_cancelled",
          this.environment,
          card.id,
          {
            broker_order_id: order.id,
            filled_quantity: quantity,
            requested_quantity: intent.quantity,
          },
        );
      }
      return;
    }

    if (status === "cancelled") {
      await this.#recordOrder(card, intent, order, "cancelled");
      if (intent.order_type === "stop") {
        const intentionallyCancelled =
          this.#intentionalStopCancellations.delete(order.id);
        if (!intentionallyCancelled && !this.#bypassSafetyChecks) {
          await this.#safetyFailure(
            card,
            "The protective stop was cancelled without a fill.",
            now,
            true,
          );
        }
      }
      return;
    }

    await this.#recordOrder(card, intent, order, "rejected");
    if (intent.order_type === "stop") {
      await this.#safetyFailure(
        card,
        "Trading 212 rejected the protective stop.",
        now,
        true,
      );
    } else if (intent.order_type === "exit") {
      await this.cards.notifyAlert(
        "Exit order rejected",
        `Trading 212 rejected the approved ${card.ticker} exit. Review the open position immediately.`,
      );
    }
  }

  async #placeProtectiveStop(card: TradeCardRow, now: Date): Promise<void> {
    if (card.stop_price === null || card.stop_price <= 0) {
      await this.#safetyFailure(
        card,
        "The filled entry has no valid protective-stop price.",
        now,
        true,
      );
      return;
    }
    if (Date.now() < (this.#stopPreparationRetryAt.get(card.id) ?? 0)) {
      return;
    }
    let intent: ExecutionIntentRow;
    let ticker: string;
    let quantity: number;
    try {
      const entries = (
        await this.rpc.getOrders(card.id, 100, this.environment)
      ).filter(
        (order) => order.order_type === "entry" && order.status === "filled",
      );
      if (entries.length !== 1 || entries[0]!.quantity <= 0) {
        throw new Error(
          "The confirmed entry quantity could not be reconciled.",
        );
      }
      quantity = entries[0]!.quantity;
      const positions = await this.broker.getPositions();
      ticker = this.broker.toT212Ticker(card.ticker);
      const position = positions.find(
        (item) => item.instrument.ticker.toUpperCase() === ticker,
      );
      if (
        position === undefined ||
        position.quantityAvailableForTrading < quantity
      ) {
        throw new Error(
          "The filled entry could not be matched to a fully available position.",
        );
      }

      const intentRows = await this.rpc.beginExecutionIntent({
        p_card_id: card.id,
        p_order_type: "stop",
        p_ticker: ticker,
        p_side: "sell",
        p_quantity: quantity,
        p_order_kind: "stop",
        p_limit_price: null,
        p_stop_price: card.stop_price,
      });
      const createdIntent = intentRows[0];
      if (createdIntent === undefined) {
        throw new Error(`Stop intent RPC returned no intent for ${card.id}.`);
      }
      intent = createdIntent;
      this.#stopPreparationRetryAt.delete(card.id);
    } catch (error) {
      this.#stopPreparationRetryAt.set(
        card.id,
        Date.now() + stopPreparationRetryMs,
      );
      await this.#safetyFailure(
        card,
        `Protective-stop preparation failed: ${errorMessage(error)}`,
        now,
        true,
      );
      return;
    }

    let order: T212Order;
    try {
      order = await this.broker.placeStopOrder({
        ticker,
        quantity: -quantity,
        stopPrice: card.stop_price,
        timeValidity: "DAY",
      });
    } catch (error) {
      await this.#handleSubmissionError(card, intent, error, now);
      return;
    }
    const submitted = await this.#markSubmitted(intent, order.id);
    await this.#processOrder(card, submitted, order, now);
  }

  async #cancelProtectiveStops(
    card: TradeCardRow,
    now: Date,
  ): Promise<boolean> {
    const ticker = this.broker.toT212Ticker(card.ticker);
    const [pendingOrders, activeCards, intents] = await Promise.all([
      this.broker.getPendingOrders(),
      this.rpc.getExecutionCards(this.environment),
      this.rpc.getExecutionIntents(),
    ]);
    const parents = new Map(
      activeCards
        .filter(
          (candidate) =>
            candidate.side === "buy" &&
            candidate.ticker.toUpperCase() === card.ticker.toUpperCase(),
        )
        .map((candidate) => [candidate.id, candidate]),
    );
    const ledgerOrders = (
      await Promise.all(
        [...parents.keys()].map((id) =>
          this.rpc.getOrders(id, 100, this.environment),
        ),
      )
    ).flat();
    const unreconciledStop = intents.find(
      (intent) =>
        parents.has(intent.card_id) &&
        intent.order_type === "stop" &&
        ["submitting", "unknown", "submitted"].includes(intent.status) &&
        !ledgerOrders.some(
          (order) =>
            order.card_id === intent.card_id &&
            order.order_type === "stop" &&
            order.broker_order_id === intent.broker_order_id,
        ),
    );
    if (unreconciledStop !== undefined) {
      return this.#waitForExit(
        card,
        `Protective stop intent ${unreconciledStop.id} has not been reconciled to the order ledger.`,
        now,
      );
    }
    const stops = ledgerOrders.filter(
      (order) =>
        order.order_type === "stop" &&
        order.status === "pending" &&
        order.side === "sell" &&
        parents.has(order.card_id),
    );
    const knownStopIds = new Set(stops.map((order) => order.broker_order_id));
    if (
      pendingOrders.some(
        (order) =>
          order.ticker.toUpperCase() === ticker &&
          order.side === "SELL" &&
          order.type.toUpperCase().includes("STOP") &&
          !knownStopIds.has(String(order.id)),
      )
    ) {
      throw new Error(
        `A protective stop for ${card.ticker} is not associated with an active card; review it before selling.`,
      );
    }
    for (const ledger of stops) {
      const id = Number(ledger.broker_order_id);
      if (!Number.isSafeInteger(id) || id < 1) {
        throw new Error("A protective stop has an invalid broker order id.");
      }
      let snapshot = pendingOrders.find((order) => order.id === id);
      if (snapshot === undefined) {
        try {
          snapshot = await this.broker.getOrderById(id);
        } catch (error) {
          if (!(error instanceof T212ApiError && error.status === 404)) {
            throw error;
          }
          const history = await this.broker.getOrderHistory(ticker, 50);
          snapshot = history.find((item) => item.order.id === id)?.order;
        }
      }
      if (snapshot === undefined) {
        return this.#waitForExit(
          card,
          `Protective stop ${id} is not yet visible in active orders or history.`,
          now,
        );
      }
      if (
        snapshot.id !== id ||
        snapshot.ticker.toUpperCase() !== ticker ||
        snapshot.side !== "SELL" ||
        !snapshot.type.toUpperCase().includes("STOP")
      ) {
        throw new Error(
          `Protective stop ${id} does not match the approved position.`,
        );
      }
      const state = normalizedStatus(snapshot.status);
      const parent = parents.get(ledger.card_id);
      if (parent === undefined) {
        throw new Error(
          `Protective stop ${id} has no corresponding active card.`,
        );
      }
      if (
        state === "filled" ||
        (state === "cancelled" && filledQuantity(snapshot) > 0)
      ) {
        const quantity = filledQuantity(snapshot, ledger.quantity);
        const price = await this.#fillPrice(snapshot, ticker, quantity);
        await this.rpc.recordOrder({
          p_card_id: ledger.card_id,
          p_broker_order_id: String(id),
          p_order_type: "stop",
          p_status: "filled",
          p_side: "sell",
          p_quantity: quantity,
          p_fill_price: price,
        });
        await this.rpc.logEvent(
          "execution.stop_filled_during_exit_cancel",
          this.environment,
          ledger.card_id,
          { broker_order_id: id, quantity },
        );
        await this.rpc.failTradeCard(
          card.id,
          "The position exited through its protective stop during exit preparation.",
        );
        await this.#proposeRemainingExit(parent, now);
        throw new Error(
          `Protective stop ${id} filled while preparing an approved exit.`,
        );
      }
      if (state === "pending") {
        const key = `${card.id}:${id}`;
        const lastRequestAt = this.#cancelRequested.get(key);
        if (
          snapshot.status.toUpperCase() !== "CANCELLING" &&
          (lastRequestAt === undefined ||
            now.getTime() - lastRequestAt >= cancellationRetryMs)
        ) {
          this.#cancelRequested.set(key, now.getTime());
          this.#intentionalStopCancellations.add(id);
          try {
            await this.broker.cancelOrder(id);
          } catch (error) {
            if (!(error instanceof T212ApiError && error.status === 404)) {
              throw error;
            }
          }
        }
        return this.#waitForExit(
          card,
          `Protective stop ${id} cancellation is not yet confirmed.`,
          now,
        );
      }
      if (state !== "cancelled") {
        throw new Error(
          `Protective stop ${id} has an unexpected terminal status: ${snapshot.status}.`,
        );
      }
      await this.rpc.recordOrder({
        p_card_id: ledger.card_id,
        p_broker_order_id: String(id),
        p_order_type: "stop",
        p_status: "cancelled",
        p_side: "sell",
        p_quantity: ledger.quantity,
        p_fill_price: null,
      });
      await this.rpc.logEvent(
        "execution.protective_stop_cancelled_for_exit",
        this.environment,
        ledger.card_id,
        { broker_order_id: id, approved_exit_card_id: card.id },
      );
      this.#intentionalStopCancellations.delete(id);
      this.#cancelRequested.delete(`${card.id}:${id}`);
    }
    return true;
  }

  async #waitForExit(
    card: TradeCardRow,
    reason: string,
    now: Date,
  ): Promise<false> {
    const started = this.#exitCancellationStartedAt.get(card.id);
    if (
      started !== undefined &&
      now.getTime() - started >= cancellationAlertMs
    ) {
      await this.#handleUnexpectedError(new Error(reason), now);
    }
    return false;
  }

  async #requestCancellation(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    order: T212Order,
    now: Date,
  ): Promise<void> {
    const key = `${intent.id}:${order.id}`;
    const lastRequestAt = this.#cancelRequested.get(key);
    if (lastRequestAt !== undefined && now.getTime() - lastRequestAt < 5_000) {
      return;
    }
    this.#cancelRequested.set(key, now.getTime());
    await this.rpc.logEvent(
      "execution.cancel_requested",
      this.environment,
      card.id,
      { broker_order_id: order.id, order_type: intent.order_type },
    );
    try {
      await this.broker.cancelOrder(order.id);
    } catch (error) {
      if (!(error instanceof T212ApiError && error.status === 404)) {
        await this.#safetyFailure(
          card,
          `Order timeout cancellation was not confirmed: ${errorMessage(error)}`,
          now,
          intent.order_type === "stop",
        );
      }
    }
  }

  async #handleSubmissionError(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    error: unknown,
    now: Date,
  ): Promise<void> {
    const ambiguous =
      error instanceof T212NetworkError ||
      error instanceof T212ResponseError ||
      !(error instanceof T212ApiError) ||
      error.status === 408 ||
      error.status >= 500;
    const reason = errorMessage(error);
    if (ambiguous) {
      await this.#setIntentUnknown(intent, reason);
      await this.#safetyFailure(
        card,
        `Order submission outcome is uncertain: ${reason}`,
        now,
        intent.order_type === "stop",
      );
      return;
    }

    await this.rpc.updateExecutionIntent({
      p_intent_id: intent.id,
      p_status: "rejected",
      p_broker_order_id: null,
      p_error_message: reason,
    });
    await this.rpc.failTradeCard(card.id, "Trading 212 rejected the order.");
    await this.rpc.logEvent(
      "execution.order_rejected",
      this.environment,
      card.id,
      { order_type: intent.order_type, reason },
    );
    if (intent.order_type === "stop") {
      await this.#safetyFailure(
        card,
        `Trading 212 rejected the protective stop: ${reason}`,
        now,
        true,
      );
    }
  }

  async #recordOrder(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    order: T212Order,
    status: "pending" | "filled" | "cancelled" | "rejected",
    quantity = intent.quantity,
    fillPrice: number | null = null,
  ): Promise<void> {
    await this.rpc.recordOrder({
      p_card_id: card.id,
      p_broker_order_id: String(order.id),
      p_order_type: intent.order_type,
      p_status: status,
      p_side: intent.side,
      p_quantity: quantity,
      p_fill_price: fillPrice,
    });
  }

  async #afterFill(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    order: T212Order,
    now: Date,
    quantity = filledQuantity(order, intent.quantity),
  ): Promise<void> {
    if (intent.order_type === "entry") {
      await this.#placeProtectiveStop(card, now);
      return;
    }
    if (intent.order_type === "stop") {
      await this.rpc.logEvent(
        "position.protective_stop_filled",
        this.environment,
        card.id,
        { broker_order_id: order.id, filled_quantity: quantity },
      );
      if (quantity < intent.quantity) {
        await this.#safetyFailure(
          card,
          "The protective stop filled only part of its quantity; residual exposure requires an approved exit.",
          now,
          true,
        );
      }
    }
    if (intent.order_type === "exit") {
      await this.rpc.logEvent(
        "position.exit_filled",
        this.environment,
        card.id,
        { broker_order_id: order.id, filled_quantity: quantity },
      );
      if (quantity < intent.quantity) {
        await this.#safetyFailure(
          card,
          "The approved exit filled only part of its quantity; residual exposure requires a new approved exit.",
          now,
          true,
        );
      }
    }
  }

  async #fillPrice(
    order: T212Order,
    ticker: string,
    quantity: number,
  ): Promise<number> {
    if (
      order.filledValue !== null &&
      order.filledValue !== undefined &&
      quantity > 0
    ) {
      const price = Math.abs(order.filledValue) / quantity;
      if (Number.isFinite(price) && price > 0) {
        return price;
      }
    }
    const history = await this.broker.getOrderHistory(ticker, 50);
    const fills = history.filter(
      (item) =>
        item.order.id === order.id &&
        item.fill != null &&
        item.fill.quantity > 0,
    );
    const totalQuantity = fills.reduce(
      (total, item) => total + (item.fill?.quantity ?? 0),
      0,
    );
    const totalValue = fills.reduce(
      (total, item) =>
        total + (item.fill?.price ?? 0) * (item.fill?.quantity ?? 0),
      0,
    );
    const price = totalQuantity > 0 ? totalValue / totalQuantity : Number.NaN;
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(
        `Trading 212 did not provide a confirmed fill price for order ${order.id}.`,
      );
    }
    return price;
  }

  async #recordFillAudit(
    card: TradeCardRow,
    intent: ExecutionIntentRow,
    order: T212Order,
    quantity: number,
    averagePrice: number,
  ): Promise<void> {
    const ticker = this.broker.toT212Ticker(intent.ticker);
    const history = await this.broker.getOrderHistory(ticker, 50);
    const fills = history.filter(
      (item) =>
        item.order.id === order.id &&
        item.fill != null &&
        item.fill.quantity > 0,
    );
    if (fills.length === 0) {
      await this.rpc.logEvent("order.fill", this.environment, card.id, {
        broker_order_id: order.id,
        quantity,
        average_price: averagePrice,
      });
      return;
    }
    for (const item of fills) {
      const fill = item.fill;
      if (fill === null || fill === undefined) {
        continue;
      }
      await this.rpc.logEvent("order.fill", this.environment, card.id, {
        broker_order_id: order.id,
        fill_id: fill.id,
        quantity: fill.quantity,
        price: fill.price,
        filled_at: fill.filledAt,
      });
    }
  }

  async #findMatchingOrders(
    intent: ExecutionIntentRow,
    now: Date,
  ): Promise<T212Order[]> {
    const ticker = this.broker.toT212Ticker(intent.ticker);
    const [pending, history] = await Promise.all([
      this.broker.getPendingOrders(),
      this.broker.getOrderHistory(ticker, 50),
    ]);
    const candidates = [...pending, ...history.map((item) => item.order)];
    const earliest = Date.parse(intent.created_at) - 30_000;
    const latest = now.getTime() + quoteFutureToleranceMs;
    const matches = new Map<number, T212Order>();
    for (const order of candidates) {
      const createdAt =
        order.createdAt === undefined
          ? Number.NaN
          : Date.parse(order.createdAt);
      const expectedType = intent.order_kind.toUpperCase();
      if (
        !Number.isFinite(createdAt) ||
        createdAt < earliest ||
        createdAt > latest ||
        order.ticker.toUpperCase() !== ticker.toUpperCase() ||
        order.side.toLowerCase() !== intent.side ||
        Math.abs(order.quantity) !== intent.quantity ||
        !order.type.toUpperCase().includes(expectedType) ||
        (intent.limit_price !== null &&
          order.limitPrice !== intent.limit_price) ||
        (intent.stop_price !== null && order.stopPrice !== intent.stop_price)
      ) {
        continue;
      }
      matches.set(order.id, order);
    }
    return [...matches.values()];
  }

  async #getOrderSnapshot(intent: ExecutionIntentRow): Promise<T212Order> {
    const id = Number(intent.broker_order_id);
    if (!Number.isSafeInteger(id) || id < 1) {
      throw new Error(
        `Execution intent ${intent.id} has an invalid broker order id.`,
      );
    }
    try {
      return await this.broker.getOrderById(id);
    } catch (error) {
      if (!(error instanceof T212ApiError && error.status === 404)) {
        throw error;
      }
      const history = await this.broker.getOrderHistory(
        this.broker.toT212Ticker(intent.ticker),
        50,
      );
      const item = history.find((entry) => entry.order.id === id);
      if (item === undefined) {
        throw new Error(
          `Broker order ${id} is absent from both active orders and order history.`,
        );
      }
      return item.order;
    }
  }

  async #markSubmitted(
    intent: ExecutionIntentRow,
    brokerOrderId: number,
  ): Promise<ExecutionIntentRow> {
    const rows = await this.rpc.updateExecutionIntent({
      p_intent_id: intent.id,
      p_status: "submitted",
      p_broker_order_id: String(brokerOrderId),
      p_error_message: null,
    });
    const submitted = rows[0];
    if (submitted === undefined) {
      throw new Error(
        `Intent RPC returned no updated intent for ${intent.id}.`,
      );
    }
    return submitted;
  }

  async #setIntentUnknown(
    intent: ExecutionIntentRow,
    reason: string,
  ): Promise<void> {
    await this.rpc.updateExecutionIntent({
      p_intent_id: intent.id,
      p_status: "unknown",
      p_broker_order_id: null,
      p_error_message: reason,
    });
  }

  async #safetyFailure(
    card: TradeCardRow,
    reason: string,
    now: Date,
    proposeFlatten: boolean,
  ): Promise<void> {
    const failureKey = `${card.id}:${reason}`;
    if (this.#completedSafetyFailures.has(failureKey)) {
      return;
    }
    const tradeDate = formatNewYorkTime(now).slice(0, 10);
    const results = await Promise.allSettled([
      this.rpc.haltDay(tradeDate, this.environment, reason),
      this.rpc.logEvent("execution.safety_failure", this.environment, card.id, {
        reason,
        flatten_proposed: proposeFlatten,
      }),
      this.cards.notifyAlert("Execution safety failure", reason),
    ]);
    const errors = results
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      )
      .map((result) => errorMessage(result.reason));

    if (proposeFlatten) {
      try {
        await this.#proposeRemainingExit(card, now);
      } catch (error) {
        errors.push(errorMessage(error));
      }
    }
    if (errors.length > 0) {
      throw new AggregateError(
        errors,
        "One or more protective execution-safety actions failed.",
      );
    }
    this.#completedSafetyFailures.add(failureKey);
  }

  async #proposeRemainingExit(card: TradeCardRow, now: Date): Promise<void> {
    const ticker = this.broker.toT212Ticker(card.ticker);
    const positions = await this.broker.getPositions();
    const position = positions.find(
      (item) => item.instrument.ticker.toUpperCase() === ticker,
    );
    const quantity = Math.max(0, position?.quantityAvailableForTrading ?? 0);
    if (position === undefined || quantity <= 0) {
      return;
    }
    const quoteResult = await this.pack.quote(
      [card.ticker],
      formatNewYorkTime(now),
      process.cwd(),
    );
    const price =
      quoteResult.quotes[card.ticker]?.price ?? position.currentPrice;
    await this.cards.createExitCard({
      ticker: card.ticker,
      quantity,
      referencePrice: price,
      setupName: "risk-flatten",
      reason:
        "A protective order could not be confirmed; approval is required to flatten.",
      position,
    });
  }

  async #failClosed(
    card: TradeCardRow,
    reason: string,
    now: Date,
  ): Promise<void> {
    await this.rpc.failTradeCard(card.id, reason);
    await this.rpc.logEvent(
      "execution.preflight_blocked",
      this.environment,
      card.id,
      { reason },
    );
    await this.cards.notifyAlert("Approved order blocked", reason);
    if (reason.includes("ambiguous") || reason.includes("duplicate")) {
      await this.#safetyFailure(card, reason, now, false);
    }
  }

  // A halt that failed (e.g. offline) must still land after errors stop.
  async #retryPendingHalt(): Promise<void> {
    const halt = this.#pendingHalt;
    if (halt === undefined) {
      return;
    }
    try {
      await this.rpc.haltDay(halt.tradeDate, this.environment, halt.reason);
      this.#pendingHalt = undefined;
    } catch (error) {
      logger.error(
        { error: errorMessage(error) },
        "Daily halt is still not recorded",
      );
    }
  }

  async #handleUnexpectedError(error: unknown, now: Date): Promise<void> {
    const message = errorMessage(error);
    if (this.#alertedErrors.has(message)) {
      return;
    }
    this.#alertedErrors.add(message);
    const tradeDate = formatNewYorkTime(now).slice(0, 10);
    const outcomes = await Promise.allSettled([
      this.rpc.haltDay(tradeDate, this.environment, message),
      this.cards.notifyAlert("Execution worker error", message),
      this.rpc.logEvent("execution.worker_error", this.environment, null, {
        reason: message,
      }),
    ]);
    if (outcomes[0].status === "rejected") {
      this.#pendingHalt = { tradeDate, reason: message };
    }
    const failures = outcomes
      .filter(
        (result): result is PromiseRejectedResult =>
          result.status === "rejected",
      )
      .map((result) => errorMessage(result.reason));
    if (failures.length > 0) {
      logger.error(
        { failures },
        "Execution error safety actions were not fully delivered",
      );
    }
  }
}

function groupIntents(
  intents: readonly ExecutionIntentRow[],
): Map<string, ExecutionIntentRow[]> {
  const grouped = new Map<string, ExecutionIntentRow[]>();
  for (const intent of intents) {
    const existing = grouped.get(intent.card_id) ?? [];
    existing.push(intent);
    grouped.set(intent.card_id, existing);
  }
  return grouped;
}

function findIntent(
  intents: readonly ExecutionIntentRow[],
  ...types: string[]
): ExecutionIntentRow | null {
  const matching = intents.filter((intent) =>
    types.includes(intent.order_type),
  );
  if (matching.length > 1) {
    throw new Error("A card has multiple intents for the same execution step.");
  }
  return matching[0] ?? null;
}

export function normalizedStatus(
  status: string,
): "pending" | "filled" | "cancelled" | "rejected" {
  const normalized = status.toUpperCase().replaceAll(" ", "_");
  if (
    ["NEW", "PENDING", "PARTIALLY_FILLED", "CANCELLING", "ACTIVE"].includes(
      normalized,
    )
  ) {
    return "pending";
  }
  if (normalized === "FILLED") {
    return "filled";
  }
  if (["CANCELLED", "CANCELED", "EXPIRED"].includes(normalized)) {
    return "cancelled";
  }
  if (["REJECTED", "FAILED"].includes(normalized)) {
    return "rejected";
  }
  throw new Error(
    `Trading 212 returned an unsupported order status: ${status}.`,
  );
}

export function filledQuantity(order: T212Order, fallback = 0): number {
  const quantity =
    order.filledQuantity === null || order.filledQuantity === undefined
      ? fallback
      : Math.abs(order.filledQuantity);
  if (!Number.isFinite(quantity) || quantity <= 0) {
    return 0;
  }
  return quantity;
}

function requiredPositive(value: number | null, label: string): number {
  if (value === null || !Number.isFinite(value) || value <= 0) {
    throw new Error(`The approved card has no valid ${label}.`);
  }
  return value;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
