import {
  createLogger,
  type BotConfig,
  type BotRpcApi,
  type Json,
  type StopCoverageRow,
  type TradingEnvironment,
} from "@t212/core";
import {
  type T212Order,
  type T212Position,
  type Trading212Client,
} from "@t212/t212";
import type { CandidateCardService } from "./card-service.js";
import type { PackBridge } from "./pack-bridge.js";
import type { MarketClock } from "./pack-schemas.js";
import { formatNewYorkTime } from "./scheduler.js";

const logger = createLogger();

type RiskRpc = Pick<
  BotRpcApi,
  | "getDayState"
  | "getExecutionCards"
  | "getExecutionIntents"
  | "getOrders"
  | "haltDay"
  | "initializeDayState"
  | "logEvent"
  | "getSafetyChecks"
  | "syncDashboardPositions"
  | "updateDailyRisk"
>;

type RiskBroker = Pick<
  Trading212Client,
  "cancelOrder" | "getAccountSummary" | "getPendingOrders" | "getPositions"
>;

type RiskCardService = Pick<
  CandidateCardService,
  "createExitCard" | "notifyAlert"
>;

type RiskPack = Pick<PackBridge, "marketClock" | "quote">;

export class RiskMonitor {
  #running = false;
  #pendingHalt: { tradeDate: string; reason: string } | undefined;
  readonly #alertedErrors = new Set<string>();

  constructor(
    readonly rpc: RiskRpc,
    readonly broker: RiskBroker,
    readonly pack: RiskPack,
    readonly cards: RiskCardService,
    readonly config: BotConfig,
    readonly environment: TradingEnvironment,
    readonly stopCoverage?: () => Promise<readonly StopCoverageRow[]>,
  ) {}

  async tick(now = new Date()): Promise<void> {
    if (this.#running) {
      return;
    }
    this.#running = true;
    try {
      await this.#retryPendingHalt();
      const safetyChecksEnabled = await this.rpc.getSafetyChecks();
      const nowNewYork = formatNewYorkTime(now);
      const clock = await this.pack.marketClock(nowNewYork, process.cwd());
      const tradeDate = clock.date;
      const fxResult = await this.pack.quote(
        ["GBPUSD=X"],
        nowNewYork,
        process.cwd(),
      );
      const gbpUsd = fxResult.quotes["GBPUSD=X"]?.price;
      if (gbpUsd === undefined || !Number.isFinite(gbpUsd) || gbpUsd <= 0) {
        throw new Error(
          `Could not obtain a positive GBP/USD rate for the daily risk monitor: ${fxResult.errors.join("; ")}`,
        );
      }

      const [account, positions, pendingOrders, stateRows] = await Promise.all([
        this.broker.getAccountSummary(),
        this.broker.getPositions(),
        this.broker.getPendingOrders(),
        this.rpc.getDayState(tradeDate, this.environment),
      ]);
      const positionSnapshot: Json = positions
        .filter((position) => position.quantity > 0)
        .map((position) => {
          const instrumentTicker = position.instrument.ticker.toUpperCase();
          return {
            ticker: symbolFromT212(instrumentTicker) ?? instrumentTicker,
            instrument_ticker: instrumentTicker,
            quantity: position.quantity,
            quantity_available: position.quantityAvailableForTrading,
            current_price: position.currentPrice,
            average_price: position.averagePricePaid,
            unrealized_pnl: position.walletImpact.unrealizedProfitLoss,
            gbp_usd: gbpUsd,
            currency:
              position.instrument.currency ??
              position.walletImpact.currency ??
              "USD",
          };
        });
      await this.rpc.syncDashboardPositions(this.environment, positionSnapshot);
      if (stateRows.length > 1) {
        throw new Error(`Multiple daily-state rows exist for ${tradeDate}.`);
      }
      let state = stateRows[0];
      if (state === undefined) {
        const equityGbp = convertToGbp(
          account.totalValue,
          account.currency,
          gbpUsd,
        );
        const initialized = await this.rpc.initializeDayState(
          tradeDate,
          equityGbp,
          this.environment,
        );
        state = initialized[0];
        if (state === undefined) {
          throw new Error(
            `Daily state initialization failed for ${tradeDate}.`,
          );
        }
        if (
          safetyChecksEnabled &&
          clock.open &&
          nowNewYork.slice(11, 16) > "09:30"
        ) {
          await this.rpc.haltDay(
            tradeDate,
            this.environment,
            "The worker started after the regular session opened and cannot verify starting equity from the session open.",
          );
          await this.cards.notifyAlert(
            "Daily baseline initialized late",
            "The daily equity baseline was unavailable after the market opened. Trading is halted for today to avoid undercounting losses.",
          );
        }
      }

      const cards = await this.rpc.getExecutionCards(this.environment);
      const committedRiskGbp = calculateCommittedRiskGbp(
        positions,
        withStopCoverage(pendingOrders, (await this.stopCoverage?.()) ?? []),
        gbpUsd,
      );
      const equityGbp = convertToGbp(
        account.totalValue,
        account.currency,
        gbpUsd,
      );
      const dailyPnlGbp = equityGbp - state.starting_equity_gbp;
      const riskStatus = assessDailyRisk(
        dailyPnlGbp,
        committedRiskGbp,
        this.config.risk.dailyLossLimitGbp,
        this.config.risk.softLimitPct,
      );
      const hardLimitReached =
        safetyChecksEnabled && riskStatus.hardLimitReached;
      const softLimitReached =
        safetyChecksEnabled && riskStatus.softLimitReached;

      await this.rpc.updateDailyRisk({
        p_trade_date: tradeDate,
        p_environment: this.environment,
        p_daily_pnl_gbp: roundMoney(dailyPnlGbp),
        p_committed_risk_gbp: roundMoney(committedRiskGbp),
        p_halt: hardLimitReached,
      });

      if (
        softLimitReached &&
        state.daily_pnl_gbp - state.committed_risk_gbp >
          -riskStatus.softLimitGbp
      ) {
        await this.rpc.logEvent(
          "risk.soft_limit_reached",
          this.environment,
          null,
          {
            daily_pnl_gbp: roundMoney(dailyPnlGbp),
            committed_risk_gbp: roundMoney(committedRiskGbp),
            threshold_gbp: riskStatus.softLimitGbp,
          },
        );
      }

      if (hardLimitReached) {
        const reason = `Daily loss plus committed stop risk reached £${Math.abs(riskStatus.pnlAfterCommittedRiskGbp).toFixed(2)} against a £${this.config.risk.dailyLossLimitGbp.toFixed(2)} limit.`;
        const cancelErrors = await this.#cancelPendingEntries(
          pendingOrders,
          cards,
        );
        const actions: Promise<unknown>[] = [
          this.#proposeFlattenCards(positions, now),
        ];
        if (!state.halted) {
          actions.push(
            this.rpc.logEvent(
              "risk.hard_limit_reached",
              this.environment,
              null,
              {
                daily_pnl_gbp: roundMoney(dailyPnlGbp),
                committed_risk_gbp: roundMoney(committedRiskGbp),
                limit_gbp: this.config.risk.dailyLossLimitGbp,
              },
            ),
            this.cards.notifyAlert("Daily hard loss limit reached", reason),
          );
        }
        const outcomes = await Promise.allSettled(actions);
        const failures = [
          ...cancelErrors,
          ...outcomes
            .filter(
              (outcome): outcome is PromiseRejectedResult =>
                outcome.status === "rejected",
            )
            .map((outcome) =>
              outcome.reason instanceof Error
                ? outcome.reason.message
                : String(outcome.reason),
            ),
        ];
        if (failures.length > 0) {
          throw new AggregateError(
            failures,
            "Hard-loss actions were not fully completed.",
          );
        }
      } else {
        await this.#proposeScheduledExits(
          positions,
          cards,
          clock,
          now,
          nowNewYork,
        );
      }

      logger.info(
        {
          tradeDate,
          environment: this.environment,
          dailyPnlGbp: roundMoney(dailyPnlGbp),
          committedRiskGbp: roundMoney(committedRiskGbp),
          softLimitReached,
          hardLimitReached,
          openPositions: positions.length,
        },
        "Daily risk monitor completed",
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const tradeDate = formatNewYorkTime(now).slice(0, 10);
      const errorKey = `${tradeDate}:${message}`;
      if (!this.#alertedErrors.has(errorKey)) {
        this.#alertedErrors.add(errorKey);
        const outcomes = await Promise.allSettled([
          this.rpc.haltDay(tradeDate, this.environment, message),
          this.cards.notifyAlert("Daily risk monitor error", message),
          this.rpc.logEvent("risk.monitor_error", this.environment, null, {
            reason: message,
          }),
        ]);
        if (outcomes[0].status === "rejected") {
          this.#pendingHalt = { tradeDate, reason: message };
        }
        const failures = outcomes
          .filter(
            (outcome): outcome is PromiseRejectedResult =>
              outcome.status === "rejected",
          )
          .map((outcome) =>
            outcome.reason instanceof Error
              ? outcome.reason.message
              : String(outcome.reason),
          );
        if (failures.length > 0) {
          logger.error(
            { failures },
            "Daily risk monitor could not complete its safety actions",
          );
        }
      }
      throw error;
    } finally {
      this.#running = false;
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
        { error: error instanceof Error ? error.message : String(error) },
        "Daily halt is still not recorded",
      );
    }
  }

  async #cancelPendingEntries(
    pendingOrders: readonly T212Order[],
    activeCards: Awaited<ReturnType<RiskRpc["getExecutionCards"]>>,
  ): Promise<string[]> {
    const [orders, intents] = await Promise.all([
      this.rpc.getOrders(null, 500, this.environment),
      this.rpc.getExecutionIntents(),
    ]);
    const activeCardIds = new Set(activeCards.map((card) => card.id));
    const entryIds = new Set(
      orders
        .filter(
          (order) =>
            order.order_type === "entry" &&
            order.side === "buy" &&
            order.status === "pending" &&
            activeCardIds.has(order.card_id),
        )
        .map((order) => order.broker_order_id),
    );
    const unresolvedEntries = intents.filter(
      (intent) =>
        intent.order_type === "entry" &&
        intent.side === "buy" &&
        ["submitting", "unknown", "submitted"].includes(intent.status) &&
        activeCardIds.has(intent.card_id),
    );
    for (const intent of unresolvedEntries) {
      if (intent.status === "submitted" && intent.broker_order_id !== null) {
        entryIds.add(intent.broker_order_id);
      }
    }

    const errors: string[] = [];
    for (const order of pendingOrders) {
      const matchingIntent = unresolvedEntries.find((intent) => {
        const orderCreatedAt =
          order.createdAt === undefined
            ? Number.NaN
            : Date.parse(order.createdAt);
        return (
          Number.isFinite(orderCreatedAt) &&
          orderCreatedAt >= Date.parse(intent.created_at) - 30_000 &&
          order.ticker.toUpperCase() === intent.ticker.toUpperCase() &&
          order.side === "BUY" &&
          Math.abs(order.quantity) === intent.quantity
        );
      });
      if (
        order.side !== "BUY" ||
        (!entryIds.has(String(order.id)) && matchingIntent === undefined)
      ) {
        continue;
      }
      try {
        await this.broker.cancelOrder(order.id);
        const cardId =
          orders.find((row) => row.broker_order_id === String(order.id))
            ?.card_id ??
          intents.find((intent) => intent.broker_order_id === String(order.id))
            ?.card_id ??
          matchingIntent?.card_id;
        await this.rpc.logEvent(
          "risk.pending_entry_cancelled",
          this.environment,
          cardId ?? null,
          {
            broker_order_id: order.id,
            reason: "Daily hard loss limit reached.",
          },
        );
      } catch (error) {
        errors.push(error instanceof Error ? error.message : String(error));
      }
    }
    return errors;
  }

  async #proposeFlattenCards(
    positions: readonly T212Position[],
    now: Date,
  ): Promise<void> {
    for (const position of positions) {
      const positionQuantity = Math.max(0, position.quantity);
      if (positionQuantity <= 0) {
        continue;
      }
      const ticker = symbolFromT212(position.instrument.ticker);
      if (ticker === null) {
        continue;
      }
      const price = await this.#referencePrice(ticker, position, now);
      await this.cards.createExitCard({
        ticker,
        quantity: positionQuantity,
        referencePrice: price,
        setupName: "risk-flatten",
        reason: "The daily hard loss limit requires an approved flatten.",
        position,
      });
    }
  }

  async #proposeScheduledExits(
    positions: readonly T212Position[],
    cards: Awaited<ReturnType<RiskRpc["getExecutionCards"]>>,
    clock: MarketClock,
    now: Date,
    nowNewYork: string,
  ): Promise<void> {
    if (!clock.open) {
      return;
    }
    const close = clock.closes ?? "16:00";
    const closeMinutes = toMinutes(close);
    const flatByMinutes = Math.min(
      toMinutes(this.config.order.flatByNy),
      Math.max(0, closeMinutes - 5),
    );
    const timeNow = toMinutes(nowNewYork.slice(11, 16));
    const isFlatTime = timeNow >= flatByMinutes;
    const protectedCards = cards.filter(
      (card) => card.status === "protected" && card.side === "buy",
    );

    for (const position of positions) {
      const quantity = Math.max(0, position.quantity);
      if (quantity <= 0) {
        continue;
      }
      const ticker = symbolFromT212(position.instrument.ticker);
      if (ticker === null) {
        continue;
      }
      const card = protectedCards.find(
        (candidate) => candidate.ticker === ticker,
      );
      const quotePrice = await this.#referencePrice(ticker, position, now);
      const targetHit =
        card?.target_price !== null &&
        card?.target_price !== undefined &&
        quotePrice >= card.target_price;
      if (!targetHit && !isFlatTime) {
        continue;
      }
      await this.cards.createExitCard({
        ticker,
        quantity: Math.min(quantity, card?.quantity ?? quantity),
        referencePrice: quotePrice,
        setupName: targetHit ? "target-exit" : "flat-by-close",
        reason: targetHit
          ? `The approved target price of ${card.target_price} was reached.`
          : `The configured flat-by-close time (${this.config.order.flatByNy} New York time) was reached.`,
        position,
      });
    }
  }

  async #referencePrice(
    ticker: string,
    position: T212Position,
    now: Date,
  ): Promise<number> {
    const quote = await this.pack.quote(
      [ticker],
      formatNewYorkTime(now),
      process.cwd(),
    );
    const price = quote.quotes[ticker]?.price ?? position.currentPrice;
    if (!Number.isFinite(price) || price <= 0) {
      throw new Error(
        `No positive reference price is available for ${ticker}.`,
      );
    }
    return price;
  }
}

// A stop being replaced is briefly absent at Trading 212. Count its old price
// so the gap does not register as an unprotected position and halt the day.
export function withStopCoverage(
  pendingOrders: readonly T212Order[],
  coverage: readonly StopCoverageRow[],
): T212Order[] {
  const stops = coverage
    .map((row) => ({
      row,
      ticker: `${row.ticker.toUpperCase()}_US_EQ`,
    }))
    .filter(
      ({ ticker }) =>
        !pendingOrders.some(
          (order) =>
            order.ticker.toUpperCase() === ticker &&
            order.side === "SELL" &&
            order.type.toUpperCase().includes("STOP"),
        ),
    )
    .map(
      ({ row, ticker }) =>
        ({
          ticker,
          side: "SELL",
          type: "STOP",
          quantity: -row.quantity,
          stopPrice: row.stop_price,
        }) as T212Order,
    );
  return [...pendingOrders, ...stops];
}

export function calculateCommittedRiskGbp(
  positions: readonly T212Position[],
  pendingOrders: readonly T212Order[],
  gbpUsd: number,
): number {
  if (!Number.isFinite(gbpUsd) || gbpUsd <= 0) {
    throw new Error(
      "Committed-risk calculation requires a positive GBP/USD rate.",
    );
  }
  let totalRisk = 0;
  for (const position of positions) {
    if (position.quantity < 0) {
      throw new Error(
        `Short position ${position.instrument.ticker} is unsupported; halt for manual review.`,
      );
    }
    const ticker = position.instrument.ticker.toUpperCase();
    if (!ticker.endsWith("_US_EQ")) {
      const walletCurrency = position.walletImpact.currency?.toUpperCase();
      if (walletCurrency === undefined) {
        throw new Error(
          `Cannot determine wallet currency for non-US position ${ticker}.`,
        );
      }
      totalRisk += convertToGbp(
        position.walletImpact.currentValue,
        walletCurrency,
        gbpUsd,
      );
      continue;
    }
    const currency = position.instrument.currency?.toUpperCase() ?? "USD";
    const quantity = Math.max(0, position.quantity);
    let remaining = quantity;
    let risk = 0;
    const stops = pendingOrders
      .filter(
        (order) =>
          order.ticker.toUpperCase() === ticker &&
          order.side === "SELL" &&
          order.type.toUpperCase().includes("STOP") &&
          order.stopPrice !== null &&
          order.stopPrice !== undefined,
      )
      .sort((left, right) => (right.stopPrice ?? 0) - (left.stopPrice ?? 0));
    for (const stop of stops) {
      if (remaining <= 0) {
        break;
      }
      const covered = Math.min(remaining, Math.abs(stop.quantity));
      risk +=
        covered * Math.max(0, position.currentPrice - (stop.stopPrice ?? 0));
      remaining -= covered;
    }
    risk += remaining * position.currentPrice;
    totalRisk += convertToGbp(risk, currency, gbpUsd);
  }
  return roundMoney(totalRisk);
}

export function assessDailyRisk(
  dailyPnlGbp: number,
  committedRiskGbp: number,
  dailyLossLimitGbp: number,
  softLimitPct: number,
): {
  pnlAfterCommittedRiskGbp: number;
  softLimitGbp: number;
  softLimitReached: boolean;
  hardLimitReached: boolean;
} {
  if (
    !Number.isFinite(dailyPnlGbp) ||
    !Number.isFinite(committedRiskGbp) ||
    committedRiskGbp < 0 ||
    !Number.isFinite(dailyLossLimitGbp) ||
    dailyLossLimitGbp <= 0 ||
    !Number.isFinite(softLimitPct) ||
    softLimitPct <= 0 ||
    softLimitPct > 100
  ) {
    throw new Error("Daily risk inputs are invalid.");
  }
  const pnlAfterCommittedRiskGbp = dailyPnlGbp - committedRiskGbp;
  const softLimitGbp = (dailyLossLimitGbp * softLimitPct) / 100;
  return {
    pnlAfterCommittedRiskGbp,
    softLimitGbp,
    softLimitReached: pnlAfterCommittedRiskGbp <= -softLimitGbp,
    hardLimitReached: pnlAfterCommittedRiskGbp <= -dailyLossLimitGbp,
  };
}

function convertToGbp(value: number, currency: string, gbpUsd: number): number {
  if (currency === "GBP") {
    return value;
  }
  if (currency === "USD") {
    return value / gbpUsd;
  }
  throw new Error(`Cannot convert risk value from ${currency} to GBP.`);
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

function symbolFromT212(ticker: string): string | null {
  const suffix = "_US_EQ";
  if (!ticker.toUpperCase().endsWith(suffix)) {
    return null;
  }
  return ticker.slice(0, -suffix.length).toUpperCase();
}

function toMinutes(value: string): number {
  const [hours, minutes] = value.split(":").map(Number);
  return (hours ?? 0) * 60 + (minutes ?? 0);
}
