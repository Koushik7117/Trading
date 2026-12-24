import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  createLogger,
  type BotConfig,
  type DayStateRow,
  type TradingEnvironment,
  type WatchlistRow,
  createWorkerRpcApi,
  type BotRpcApi,
} from "@t212/core";
import {
  Trading212Client,
  UnknownTickerError,
  UsTickerMap,
  type T212AccountSummary,
  type T212Position,
} from "@t212/t212";
import {
  candidateSchema,
  exitPlanSchema,
  offlineStateSchema,
  riskResultSchema,
  riskStateSchema,
  timeMachineResultSchema,
  type Candidate,
  type MarketClock,
  type ScannerHit,
} from "./pack-schemas.js";
import {
  PackBridge,
  PackFileError,
  readBudgetOrdersFile,
  readEntryFile,
  readPackFile,
} from "./pack-bridge.js";
import { PythonOutputError, PythonToolError } from "./python-runner.js";
import {
  isFreshMover,
  isFreshTimestamp,
  type MarketMover,
  type MarketMovers,
} from "./market-movers.js";

const logger = createLogger();
const defaultRuntimeDirectory = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../.runtime",
  "worker",
);
const duplicateStateSchema = z
  .object({
    version: z.literal(1),
    keys: z.array(
      z
        .object({
          date: z.string(),
          ticker: z.string(),
          setup: z.string(),
        })
        .strict(),
    ),
  })
  .strict();

interface DuplicateState {
  version: 1;
  keys: { date: string; ticker: string; setup: string }[];
}

interface PortfolioPosition {
  ticker: string;
  shares: number;
  lots?: { shares: number; cost: number }[];
}

interface PortfolioData {
  cash: number;
  positions: PortfolioPosition[];
  equityUsd: number;
}

interface PipelineInputs {
  nowNewYork: string;
  clock: MarketClock;
  watchlist: string[];
  killSwitch: boolean;
  safetyChecksEnabled?: boolean;
  dayState: DayStateRow | null;
  currentPnlGbp: number | null;
  entryOrdersToday: number;
  riskStateOrders: {
    date: string;
    status: "placed";
    side: "buy";
    symbol: string;
    kind: "entry";
    max_loss: number;
  }[];
  tickerMap: UsTickerMap;
  portfolio: PortfolioData;
  positionPrices: Record<string, number>;
  fxRate: number;
  offline: boolean;
  offlineFixtures?: PackBridge["offlineFixtures"];
}

export interface CandidateSkip {
  ticker: string | null;
  setup: string | null;
  stage: string;
  reason: string;
}

export interface PipelineResult {
  date: string;
  scanned: string[];
  candidates: Candidate[];
  skipped: CandidateSkip[];
  gated: string | null;
}

export interface CandidatePipelineOptions {
  config: BotConfig;
  environment: TradingEnvironment;
  rpc?: BotRpcApi;
  broker?: Trading212Client;
  pack?: PackBridge;
  offlineStatePath?: string;
  runtimeDirectory?: string;
  movers?: Pick<MarketMovers, "gainers">;
}

export class CandidatePipeline {
  readonly #pack: PackBridge;
  readonly #runtimeDirectory: string;
  #running = false;

  constructor(readonly options: CandidatePipelineOptions) {
    this.#pack = options.pack ?? new PackBridge();
    this.#runtimeDirectory = resolve(
      options.runtimeDirectory ??
        join(defaultRuntimeDirectory, options.environment),
    );
  }

  async runCycle(nowOverride?: string): Promise<PipelineResult> {
    if (this.#running) {
      const result = emptyResult(nowOverride ?? "");
      result.gated = "A scan cycle is already running.";
      return result;
    }

    this.#running = true;
    try {
      let inputs = await this.#loadInputs(nowOverride);
      const result = emptyResult(inputs.nowNewYork.slice(0, 10));
      result.date = inputs.clock.date;

      const gateReason = this.#gateReason(inputs.clock, inputs);
      if (gateReason !== null) {
        result.gated = gateReason;
        logger.info(
          { date: result.date, reason: gateReason },
          "Candidate scan skipped by a safety gate",
        );
        return result;
      }
      if (!inputs.offline) {
        inputs = await this.#loadLiveAccount(inputs);
        const accountGateReason = this.#gateReason(inputs.clock, inputs);
        if (accountGateReason !== null) {
          result.gated = accountGateReason;
          logger.info(
            { date: result.date, reason: accountGateReason },
            "Candidate scan skipped by a safety gate",
          );
          return result;
        }
      }

      const { workspace, runtimeDirectory } = this.#createWorkspaces();
      try {
        const moverUpdates = new Map<string, MarketMover>();
        if (
          this.options.config.marketMovers.enabled &&
          inputs.clock.calendar_known &&
          inputs.clock.open &&
          (!inputs.offline || this.options.movers !== undefined)
        ) {
          if (this.options.movers === undefined) {
            throw new Error("Market movers are enabled but not configured.");
          }
          try {
            for (const mover of await this.options.movers.gainers()) {
              if (isFreshMover(mover)) {
                moverUpdates.set(mover.ticker, mover);
              } else {
                result.skipped.push({
                  ticker: mover.ticker,
                  setup: null,
                  stage: "market-movers",
                  reason: "The market-mover snapshot is stale or future-dated.",
                });
              }
            }
          } catch (error) {
            const reason =
              error instanceof Error
                ? error.message
                : "Market-movers request failed.";
            logger.error({ reason }, "Market-mover discovery failed");
            result.skipped.push({
              ticker: null,
              setup: null,
              stage: "market-movers",
              reason,
            });
          }
        }
        const validTickers = this.#supportedWatchlist(
          [...inputs.watchlist, ...moverUpdates.keys()],
          inputs.tickerMap,
          result.skipped,
        );
        if (validTickers.length === 0) {
          logger.info(
            { date: result.date, skipped: result.skipped },
            "No supported US tickers are enabled",
          );
          return result;
        }

        const fxAndQuote = {
          fxRate: inputs.fxRate,
          quoteDirectory: inputs.offline
            ? inputs.offlineFixtures?.alertQuoteDirectory
            : undefined,
        };
        const packConfig = this.#makePackConfig(
          fxAndQuote.fxRate,
          inputs.portfolio.equityUsd,
        );
        const configPath = join(workspace, "pack-config.json");
        writeJson(configPath, packConfig);
        const portfolioPath = join(workspace, "portfolio.json");
        writeJson(portfolioPath, {
          cash: inputs.portfolio.cash,
          positions: inputs.portfolio.positions,
        });
        const modes = new Set(
          this.options.config.scan.setups.map((setup) =>
            setup === "orb" ? "orb" : "daily",
          ),
        );
        const hits: { hit: ScannerHit; configuredSetup: string }[] = [];

        for (const mode of modes) {
          const scan = await this.#pack.scan(
            mode,
            validTickers,
            inputs.nowNewYork,
            workspace,
            configPath,
            inputs.offline
              ? mode === "orb"
                ? inputs.offlineFixtures?.scannerOrb
                : inputs.offlineFixtures?.scannerDaily
              : undefined,
          );
          result.scanned.push(...validTickers);
          for (const hit of scan.hits) {
            const ticker = hit.symbol.toUpperCase();
            if (!validTickers.includes(ticker)) {
              result.skipped.push({
                ticker,
                setup: null,
                stage: "scanner",
                reason:
                  "Scanner returned a ticker outside the enabled watchlist.",
              });
              continue;
            }
            const configuredSetup = this.options.config.scan.setups.find(
              (setup) =>
                (setup === "orb" &&
                  mode === "orb" &&
                  hit.setups.includes("orb")) ||
                (setup !== "orb" &&
                  mode === "daily" &&
                  hit.setups.includes(setup)),
            );
            if (configuredSetup !== undefined) {
              hits.push({ hit, configuredSetup });
            }
          }
        }

        const uniqueScanTickers = [...new Set(result.scanned)];
        result.scanned = uniqueScanTickers;
        if (hits.length === 0) {
          logger.info(
            {
              date: result.date,
              scanned: result.scanned,
              skipped: result.skipped,
            },
            "Scan completed without actionable hits",
          );
          return result;
        }

        const news = await this.#pack.news(
          validTickers,
          inputs.nowNewYork,
          workspace,
          join(runtimeDirectory, "news-state.json"),
          inputs.offline ? inputs.offlineFixtures?.newsDirectory : undefined,
        );
        const requestedQuotes = [...new Set(hits.map(({ hit }) => hit.symbol))];
        const quotes = await this.#pack.quote(
          requestedQuotes,
          inputs.nowNewYork,
          workspace,
          fxAndQuote.quoteDirectory,
        );
        const quoteValues = Object.fromEntries(
          Object.entries(quotes.quotes).map(([ticker, quote]) => [
            ticker,
            quote.price,
          ]),
        );
        const timestamp = inputs.offline
          ? `${inputs.nowNewYork.replace(" ", "T")}:00-04:00`
          : new Date().toISOString();
        const pricesPath = join(workspace, "prices.json");
        const priceValues = {
          ...inputs.positionPrices,
          ...quoteValues,
        };
        writeJson(pricesPath, {
          as_of: timestamp,
          prices: priceValues,
          detail: Object.fromEntries(
            Object.entries(priceValues).map(([ticker]) => [
              ticker,
              {
                time: timestamp,
                fetched: timestamp,
                source: quotes.quotes[ticker]?.source ?? "Trading 212",
              },
            ]),
          ),
        });
        const riskStatePath = join(runtimeDirectory, "broker-state.json");
        const storedRiskState = existsSync(riskStatePath)
          ? readPackFile(riskStatePath, riskStateSchema)
          : { orders: [] };
        const existingEntryCount = storedRiskState.orders.filter((order) => {
          const date = String(order.date ?? order.at ?? "").slice(0, 10);
          const status = String(order.status ?? "").toLowerCase();
          return (
            date === result.date &&
            ["placed", "filled"].includes(status) &&
            String(order.side ?? "").toLowerCase() === "buy"
          );
        }).length;
        const cycleRiskStatePath = join(workspace, "risk-state.json");
        writeJson(cycleRiskStatePath, {
          orders: [
            ...storedRiskState.orders,
            ...inputs.riskStateOrders.slice(existingEntryCount),
          ],
        });
        const duplicatePath = join(runtimeDirectory, "candidates.json");
        const duplicates = loadDuplicateState(duplicatePath);

        for (const { hit, configuredSetup } of hits) {
          const ticker = hit.symbol.toUpperCase();
          if (
            inputs.entryOrdersToday + result.candidates.length >=
            this.options.config.risk.maxTradesPerDay
          ) {
            result.skipped.push({
              ticker,
              setup: configuredSetup,
              stage: "trade-limit",
              reason: `The daily entry limit of ${this.options.config.risk.maxTradesPerDay} has been reached.`,
            });
            continue;
          }
          const duplicateKey = `${result.date}|${ticker}|${configuredSetup}`;
          if (
            duplicates.keys.some(
              (key) =>
                `${key.date}|${key.ticker}|${key.setup}` === duplicateKey,
            ) ||
            result.candidates.some(
              (candidate) =>
                candidate.ticker === ticker &&
                candidate.setup === configuredSetup,
            )
          ) {
            result.skipped.push({
              ticker,
              setup: configuredSetup,
              stage: "dedupe",
              reason:
                "A candidate for this ticker and setup already exists today.",
            });
            continue;
          }
          let stage = "entry";
          try {
            const setupType = configuredSetup === "orb" ? "orb" : "level";
            if (setupType === "level" && hit.level === undefined) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "entry",
                reason:
                  "The daily scanner hit has no entry level; no level was invented.",
              });
              continue;
            }
            const quote = quotes.quotes[ticker];
            if (quote === undefined) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "quote",
                reason:
                  quotes.errors.find((error) =>
                    error.toUpperCase().includes(ticker),
                  ) ?? "No current quote was returned for the candidate.",
              });
              continue;
            }
            const mover = inputs.watchlist.includes(ticker)
              ? undefined
              : moverUpdates.get(ticker);
            const quoteUpdatedAt = inputs.offline
              ? Date.now()
              : Date.parse(quote.time ?? "");
            if (mover !== undefined && !isFreshTimestamp(quoteUpdatedAt)) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "market-movers",
                reason: "The candidate quote is stale or missing a timestamp.",
              });
              continue;
            }

            const entryPath = join(
              workspace,
              `${ticker}-${configuredSetup}-entry.json`,
            );
            const entry = await this.#pack.entry(
              ticker,
              setupType,
              inputs.nowNewYork,
              workspace,
              configPath,
              entryPath,
              inputs.offline ? inputs.offlineFixtures?.entryChart : undefined,
              hit.level,
            );
            const entryFile = readEntryFile(entryPath);
            if (
              entry.status !== "triggered" ||
              entryFile.status !== "triggered"
            ) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "entry",
                reason:
                  entry.reason ??
                  `Entry status was ${entry.status}; no order candidate was produced.`,
              });
              continue;
            }

            const planPath = join(
              workspace,
              `${ticker}-${configuredSetup}-plan.json`,
            );
            stage = "exit";
            await this.#pack.exitPlan(
              entryPath,
              inputs.nowNewYork,
              this.options.config.order.flatByNy,
              workspace,
              configPath,
              planPath,
            );
            readPackFile(planPath, exitPlanSchema);

            const timeMachinePath = join(
              workspace,
              `${ticker}-${configuredSetup}-time-machine.json`,
            );
            stage = "time-machine";
            const timeMachine = await this.#pack.timeMachine(
              planPath,
              inputs.nowNewYork,
              this.options.config.order.flatByNy,
              workspace,
              timeMachinePath,
              inputs.offline
                ? inputs.offlineFixtures?.timeMachineChart
                : undefined,
            );
            readPackFile(timeMachinePath, timeMachineResultSchema);

            const ordersPath = join(
              workspace,
              `${ticker}-${configuredSetup}-orders.json`,
            );
            stage = "budget";
            const budget = await this.#pack.budget(
              planPath,
              configPath,
              portfolioPath,
              pricesPath,
              inputs.nowNewYork,
              this.options.config.order.entryType,
              workspace,
              ordersPath,
            );
            if (budget.sizing.refusal !== null || budget.orders.length === 0) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "budget",
                reason:
                  budget.sizing.refusal ??
                  "The budget tool did not produce an order.",
              });
              continue;
            }
            const ordersFile = readBudgetOrdersFile(ordersPath);
            if (ordersFile.orders.length !== 1) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "budget",
                reason: `Expected one proposed order; received ${ordersFile.orders.length}.`,
              });
              continue;
            }

            const riskPath = join(
              workspace,
              `${ticker}-${configuredSetup}-risk.json`,
            );
            stage = "risk";
            const risk = await this.#pack.risk(
              ordersPath,
              configPath,
              portfolioPath,
              pricesPath,
              cycleRiskStatePath,
              riskPath,
              inputs.nowNewYork,
              workspace,
            );
            readPackFile(riskPath, riskResultSchema);
            const verdict = risk.results[0];
            if (verdict === undefined || verdict.verdict !== "PASS") {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "risk",
                reason:
                  verdict?.reasons.join("; ") ||
                  "Risk did not return a passing verdict.",
              });
              continue;
            }

            const candidate = candidateSchema.parse({
              ticker,
              setup: configuredSetup,
              date: result.date,
              entryPrice: budget.sizing.entry,
              stopPrice: budget.sizing.stop,
              targetPrice: budget.sizing.target,
              quantity: budget.sizing.qty,
              riskPerShareUsd: budget.sizing.risk_per_share,
              maxLossUsd: budget.sizing.max_loss,
              maxLossGbp: budget.sizing.max_loss / fxAndQuote.fxRate,
              gbpUsdRate: fxAndQuote.fxRate,
              timeMachineOdds: timeMachine.mc.p_target,
              news: news.items.filter(
                (item) =>
                  item.ticker === ticker || item.touches?.includes(ticker),
              ),
              environment: this.options.environment,
              dataSource: inputs.offline ? "offline-fixture" : "live-yahoo",
              ...(mover
                ? {
                    candidateSource: "market_mover",
                    moverData: { ...mover, quoteUpdatedAt },
                  }
                : {}),
            });
            if (
              this.options.environment === "live" &&
              candidate.quantity > this.options.config.risk.maxSharesPerTrade
            ) {
              result.skipped.push({
                ticker,
                setup: configuredSetup,
                stage: "go-live-share-cap",
                reason: `Live first-week share cap is ${this.options.config.risk.maxSharesPerTrade} shares per trade.`,
              });
              continue;
            }
            result.candidates.push(candidate);
            if (candidate.candidateSource !== "market_mover") {
              duplicates.keys.push({
                date: result.date,
                ticker,
                setup: configuredSetup,
              });
              saveDuplicateState(duplicatePath, duplicates);
            }
          } catch (error) {
            if (
              !(error instanceof PythonToolError) &&
              !(error instanceof PythonOutputError) &&
              !(error instanceof PackFileError)
            ) {
              throw error;
            }
            result.skipped.push({
              ticker,
              setup: configuredSetup,
              stage,
              reason: error.message,
            });
            logger.error(
              {
                date: result.date,
                ticker,
                setup: configuredSetup,
                stage,
                err: error,
              },
              "Candidate processing step failed",
            );
          }
        }

        logger.info(
          {
            date: result.date,
            scanned: result.scanned,
            candidateCount: result.candidates.length,
            skipped: result.skipped,
          },
          "Candidate scan cycle completed",
        );
        return result;
      } finally {
        rmSync(workspace, { recursive: true, force: true });
      }
    } finally {
      this.#running = false;
    }
  }

  async #loadInputs(nowOverride?: string): Promise<PipelineInputs> {
    if (this.options.offlineStatePath !== undefined) {
      const state = readPackFile(
        this.options.offlineStatePath,
        offlineStateSchema,
      );
      const fixtureTime = nowOverride ?? state.nowNewYork;
      const clock = await this.#pack.marketClock(fixtureTime, process.cwd());
      const tickerMap = new UsTickerMap(
        state.instrumentTickers.map((ticker) => ({ ticker })),
      );
      const accountCashUsd =
        state.account.cashAvailableToTradeGbp * state.gbpUsdRate;
      return {
        nowNewYork: fixtureTime,
        clock,
        watchlist: state.watchlist,
        killSwitch: state.killSwitch,
        dayState: state.dayState
          ? ({
              trade_date: fixtureTime.slice(0, 10),
              environment: this.options.environment,
              starting_equity_gbp: state.account.cashAvailableToTradeGbp,
              realised_pnl_gbp: state.dayState.realised_pnl_gbp,
              unrealised_pnl_gbp: state.dayState.unrealised_pnl_gbp,
              daily_pnl_gbp:
                state.dayState.realised_pnl_gbp +
                state.dayState.unrealised_pnl_gbp,
              committed_risk_gbp: 0,
              halted: state.dayState.halted,
              updated_at: fixtureTime,
            } satisfies DayStateRow)
          : null,
        currentPnlGbp: state.dayState
          ? state.dayState.realised_pnl_gbp + state.dayState.unrealised_pnl_gbp
          : null,
        entryOrdersToday: state.entryOrdersToday ?? 0,
        riskStateOrders: [],
        tickerMap,
        portfolio: {
          cash: accountCashUsd,
          positions: [],
          equityUsd: accountCashUsd,
        },
        positionPrices: {},
        fxRate: state.gbpUsdRate,
        offline: true,
        offlineFixtures: this.#pack.offlineFixtures,
      };
    }

    const nowNewYork = nowOverride ?? newYorkNow();
    const clock = await this.#pack.marketClock(nowNewYork, process.cwd());
    if (this.options.rpc === undefined) {
      throw new Error("Live candidate scans require the Supabase RPC client.");
    }
    const [watchlistRows, killSwitch, dayRows, orders, safetyChecksEnabled] =
      await Promise.all([
        this.options.rpc.getWatchlist(),
        this.options.rpc.getKillSwitch(),
        this.options.rpc.getDayState(clock.date, this.options.environment),
        this.options.rpc.getOrders(null, 500, this.options.environment),
        this.options.rpc.getSafetyChecks(),
      ]);
    if ((!clock.calendar_known || !clock.open) && safetyChecksEnabled) {
      return {
        nowNewYork,
        clock,
        watchlist: [],
        killSwitch: false,
        dayState: null,
        currentPnlGbp: null,
        entryOrdersToday: 0,
        riskStateOrders: [],
        tickerMap: new UsTickerMap([]),
        portfolio: { cash: 0, positions: [], equityUsd: 0 },
        positionPrices: {},
        fxRate: 1,
        offline: false,
        safetyChecksEnabled,
      };
    }
    if (dayRows.length > 1) {
      throw new Error(
        `Supabase returned multiple day-state rows for ${clock.date}.`,
      );
    }
    const dayState = dayRows[0] ?? null;
    const watchlist = watchlistRows
      .filter((row: WatchlistRow) => row.enabled)
      .map((row: WatchlistRow) => row.ticker);
    const riskStateOrders: PipelineInputs["riskStateOrders"] = orders
      .filter(
        (order) =>
          ["placed", "filled"].includes(order.status.toLowerCase()) &&
          order.side.toLowerCase() === "buy" &&
          newYorkDateFromIso(order.created_at) === clock.date,
      )
      .map(() => ({
        date: clock.date,
        status: "placed",
        side: "buy",
        symbol: "",
        kind: "entry",
        max_loss: 0,
      }));

    return {
      nowNewYork,
      clock,
      watchlist,
      killSwitch,
      dayState,
      currentPnlGbp: null,
      entryOrdersToday: riskStateOrders.length,
      riskStateOrders,
      tickerMap: new UsTickerMap([]),
      portfolio: { cash: 0, positions: [], equityUsd: 0 },
      positionPrices: {},
      fxRate: 1,
      offline: false,
      safetyChecksEnabled,
    };
  }

  async #loadLiveAccount(inputs: PipelineInputs): Promise<PipelineInputs> {
    if (this.options.broker === undefined) {
      throw new Error("Live candidate scans require the Trading 212 client.");
    }

    const fxResult = await this.#pack.quote(
      ["GBPUSD=X"],
      inputs.nowNewYork,
      process.cwd(),
    );
    const fxRate = fxResult.quotes["GBPUSD=X"]?.price;
    if (fxRate === undefined || fxRate <= 0) {
      throw new Error(
        `Could not obtain a positive GBP/USD rate: ${fxResult.errors.join("; ")}`,
      );
    }
    const [account, positions, instruments] = await Promise.all([
      this.options.broker.getAccountSummary(),
      this.options.broker.getPositions(),
      this.options.broker.getInstruments(),
    ]);
    const tickerMap = new UsTickerMap(instruments);
    const equityUsd = convertToUsd(
      account.totalValue,
      account.currency,
      fxRate,
    );
    if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
      throw new Error("Trading 212 returned a non-positive account value.");
    }
    const cashUsd = convertToUsd(
      account.cash.availableToTrade,
      account.currency,
      fxRate,
    );
    const currentPnlGbp =
      inputs.dayState === null
        ? null
        : convertToGbp(account.totalValue, account.currency, fxRate) -
          inputs.dayState.starting_equity_gbp;
    const positionPrices: Record<string, number> = {};
    const portfolioPositions = positions.map((position) =>
      this.#portfolioPosition(
        position,
        account,
        tickerMap,
        fxRate,
        positionPrices,
      ),
    );

    return {
      ...inputs,
      tickerMap,
      portfolio: {
        cash: cashUsd,
        positions: portfolioPositions,
        equityUsd,
      },
      positionPrices,
      fxRate,
      currentPnlGbp,
    };
  }

  #portfolioPosition(
    position: T212Position,
    account: T212AccountSummary,
    tickerMap: UsTickerMap,
    fxRate: number,
    positionPrices: Record<string, number>,
  ): PortfolioPosition {
    const rawTicker = position.instrument.ticker.toUpperCase();
    const quantity = position.quantity;
    try {
      const ticker = tickerMap.fromT212Ticker(rawTicker);
      positionPrices[ticker] = convertToUsd(
        position.currentPrice,
        position.instrument.currency ?? "USD",
        fxRate,
      );
      return { ticker, shares: quantity };
    } catch (error) {
      if (!(error instanceof UnknownTickerError)) {
        throw error;
      }
      const currency = position.walletImpact.currency ?? account.currency;
      const valueUsd = convertToUsd(
        position.walletImpact.currentValue,
        currency,
        fxRate,
      );
      return {
        ticker: rawTicker,
        shares: quantity,
        lots: [{ shares: quantity, cost: valueUsd }],
      };
    }
  }

  #gateReason(clock: MarketClock, inputs: PipelineInputs): string | null {
    if (inputs.safetyChecksEnabled === false) {
      return null;
    }
    if (!clock.calendar_known) {
      return "The NYSE calendar is unknown for this date; failing closed.";
    }
    if (!clock.open) {
      return `NYSE is closed: ${clock.reason}.`;
    }

    const [startHour, startMinute] =
      this.options.config.scan.tradingWindow.start.split(":").map(Number);
    const [configuredEndHour, configuredEndMinute] =
      this.options.config.scan.tradingWindow.end.split(":").map(Number);
    const [closeHour, closeMinute] = (clock.closes ?? "16:00")
      .split(":")
      .map(Number);
    const nowParts = inputs.nowNewYork.slice(11, 16).split(":").map(Number);
    const nowMinutes = (nowParts[0] ?? 0) * 60 + (nowParts[1] ?? 0);
    const startMinutes = (startHour ?? 0) * 60 + (startMinute ?? 0);
    const endMinutes = Math.min(
      (configuredEndHour ?? 0) * 60 + (configuredEndMinute ?? 0),
      (closeHour ?? 16) * 60 + (closeMinute ?? 0),
    );
    if (nowMinutes < startMinutes || nowMinutes > endMinutes) {
      return `Outside the configured New York trading window (${this.options.config.scan.tradingWindow.start}-${this.options.config.scan.tradingWindow.end}; session closes ${clock.closes ?? "unknown"}).`;
    }
    if (inputs.killSwitch) {
      return "The Supabase kill switch is enabled.";
    }
    if (inputs.dayState?.halted) {
      return "The current trading day is halted.";
    }
    if (!inputs.offline && inputs.dayState === null) {
      return "No day-state starting-equity baseline exists for this trading day.";
    }
    if (inputs.dayState !== null) {
      const currentPnlGbp =
        inputs.currentPnlGbp ??
        inputs.dayState.realised_pnl_gbp + inputs.dayState.unrealised_pnl_gbp;
      const lossGbp = currentPnlGbp - inputs.dayState.committed_risk_gbp;
      const softLossGbp =
        (this.options.config.risk.dailyLossLimitGbp *
          this.options.config.risk.softLimitPct) /
        100;
      if (lossGbp <= -softLossGbp) {
        return `Daily P&L reached the soft-loss threshold (£${softLossGbp.toFixed(2)}).`;
      }
    }
    if (inputs.entryOrdersToday >= this.options.config.risk.maxTradesPerDay) {
      return `The daily entry limit of ${this.options.config.risk.maxTradesPerDay} has been reached.`;
    }
    return null;
  }

  #supportedWatchlist(
    watchlist: readonly string[],
    tickerMap: UsTickerMap,
    skipped: CandidateSkip[],
  ): string[] {
    const valid: string[] = [];
    for (const rawTicker of [...new Set(watchlist)]) {
      try {
        valid.push(tickerMap.fromT212Ticker(tickerMap.toT212Ticker(rawTicker)));
      } catch (error) {
        if (!(error instanceof UnknownTickerError)) {
          throw error;
        }
        skipped.push({
          ticker: rawTicker,
          setup: null,
          stage: "ticker-map",
          reason: error.message,
        });
      }
    }
    return [...new Set(valid)];
  }

  #makePackConfig(fxRate: number, equityUsd: number): Record<string, unknown> {
    const risk = this.options.config.risk;
    const maxPositionUsd = risk.maxPositionGbp * fxRate;
    const maxPositionPct =
      equityUsd > 0 ? Math.min(100, (maxPositionUsd / equityUsd) * 100) : 0;
    return {
      budget: equityUsd,
      cash_buffer_pct: 0,
      max_position_pct: maxPositionPct,
      max_order_usd: maxPositionUsd,
      min_order_usd: 5,
      max_loss_per_trade_usd: risk.maxLossPerTradeGbp * fxRate,
      max_daily_loss_usd: risk.dailyLossLimitGbp * fxRate,
      max_trades_per_day: risk.maxTradesPerDay,
      max_orders_per_day: risk.maxTradesPerDay,
      min_reward_risk: risk.minRewardRisk,
      require_stop: true,
      no_entries_before: this.options.config.scan.tradingWindow.start,
      no_entries_after: this.options.config.scan.tradingWindow.end,
      flat_by: this.options.config.order.flatByNy,
      fractional: false,
      paper: this.options.environment === "demo",
      blocked: [],
      allow_options: false,
      allow_margin: false,
      allow_short: false,
      pdt_guard: false,
    };
  }

  #createWorkspaces(): {
    workspace: string;
    runtimeDirectory: string;
  } {
    const workspace = mkdtempSync(join(tmpdir(), "t212-worker-cycle-"));
    const runtimeDirectory = this.#runtimeDirectory;
    mkdirSync(runtimeDirectory, { recursive: true });
    return { workspace, runtimeDirectory };
  }
}

export function createLivePipeline(
  config: BotConfig,
  environment: TradingEnvironment,
): CandidatePipeline {
  if (environment !== "demo" && environment !== "live") {
    throw new Error(`Unsupported Trading 212 environment: ${environment}`);
  }
  const supabaseUrl = process.env.SUPABASE_URL;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl?.trim() || !serviceRoleKey?.trim()) {
    throw new Error(
      "Live scans require SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.",
    );
  }
  const rpc = createWorkerRpcApi(supabaseUrl, serviceRoleKey);
  const broker = Trading212Client.fromEnvironment();
  return new CandidatePipeline({
    config,
    environment,
    rpc,
    broker,
  });
}

export function createOfflinePipeline(
  config: BotConfig,
  environment: TradingEnvironment,
  offlineStatePath = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "../fixtures",
    "offline-state.json",
  ),
  runtimeDirectory = join(defaultRuntimeDirectory, "offline"),
): CandidatePipeline {
  return new CandidatePipeline({
    config,
    environment,
    offlineStatePath,
    runtimeDirectory,
    pack: new PackBridge(),
  });
}

function emptyResult(date: string): PipelineResult {
  return { date, scanned: [], candidates: [], skipped: [], gated: null };
}

function loadDuplicateState(path: string): DuplicateState {
  if (!existsSync(path)) {
    return { version: 1, keys: [] };
  }
  const contents = readFileSync(path, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(contents) as unknown;
  } catch (cause) {
    throw new PackFileError(
      `Duplicate-candidate state ${path} is not valid JSON.`,
      path,
      { cause },
    );
  }
  return duplicateStateSchema.parse(value);
}

function saveDuplicateState(path: string, state: DuplicateState): void {
  const temporary = `${path}.${process.pid}.tmp`;
  writeJson(temporary, state);
  renameSync(temporary, path);
}

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

export function newYorkNow(date = new Date()): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${value.year}-${value.month}-${value.day} ${value.hour}:${value.minute}`;
}

function convertToUsd(
  value: number,
  currency: string,
  gbpUsdRate: number,
): number {
  if (currency === "USD") {
    return value;
  }
  if (currency === "GBP") {
    return value * gbpUsdRate;
  }
  throw new Error(`Cannot convert account value from ${currency} to USD.`);
}

function convertToGbp(
  value: number,
  currency: string,
  gbpUsdRate: number,
): number {
  if (currency === "GBP") {
    return value;
  }
  if (currency === "USD") {
    return value / gbpUsdRate;
  }
  throw new Error(`Cannot convert account value from ${currency} to GBP.`);
}

function newYorkDateFromIso(timestamp: string): string {
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new Error(
      `Supabase returned an invalid order timestamp: ${timestamp}`,
    );
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}
