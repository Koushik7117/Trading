import { createHmac, randomBytes, createHash } from "node:crypto";
import type {
  BotConfig,
  BotRpcApi,
  Json,
  TradingEnvironment,
} from "@t212/core";
import { createLogger, SupabaseRpcError } from "@t212/core";
import { candidateSchema, type Candidate } from "./pack-schemas.js";
import type { CandidateSkip, PipelineResult } from "./candidate-pipeline.js";
import { NotificationDeliveryError, type Notifier } from "./notifier.js";
import { PackBridge } from "./pack-bridge.js";
import { formatNewYorkTime } from "./scheduler.js";
import { isFreshTimestamp } from "./market-movers.js";
import { estimateSellPnlGbp } from "./sell-pnl.js";
import type { T212Position } from "@t212/t212";

const logger = createLogger();

export interface ApprovalCardConfiguration {
  baseUrl: string;
  hmacSecret: string;
  ownerEmail: string;
}

export interface ExitCardProposal {
  ticker: string;
  quantity: number;
  referencePrice: number;
  setupName:
    | "target-exit"
    | "flat-by-close"
    | "risk-flatten"
    | `emergency-exit-${string}`;
  reason: string;
  /** Broker position used for the display-only GBP P&L estimate. */
  position?: T212Position;
}

export interface SellEstimateSource {
  gbpUsd(): Promise<number | undefined>;
  save(cardId: string, estimatedPnlGbp: number): Promise<boolean>;
}

interface StopChangeFields {
  ticker: string;
  quantity: number;
  newStopPrice: number;
  oldStopPrice: number;
  oldBrokerOrderId: string;
  parentCardId: string;
  targetPrice: number;
}

interface CanonicalOrderFields {
  ticker: string;
  side: "buy" | "sell";
  quantity: number;
  entryType: "market" | "limit";
  limitPrice: number | null;
  stopPrice: number | null;
  targetPrice: number | null;
}

export class CandidateCardService {
  constructor(
    readonly rpc: BotRpcApi,
    readonly notifier: Notifier,
    readonly config: BotConfig,
    readonly environment: TradingEnvironment,
    readonly approval: ApprovalCardConfiguration,
    readonly marketClock: Pick<PackBridge, "marketClock"> = new PackBridge(),
    readonly sellEstimate?: SellEstimateSource,
  ) {
    validateApprovalConfiguration(approval);
  }

  async processCycle(result: PipelineResult): Promise<void> {
    for (const skipped of result.skipped) {
      await this.#auditSkipped(skipped, result.date);
    }
    for (const candidate of result.candidates) {
      try {
        await this.#createAndNotify(candidate);
      } catch (error) {
        await this.rpc.logEvent(
          "candidate.card_failed",
          this.environment,
          null,
          {
            ticker: candidate.ticker,
            setup: candidate.setup,
            error: error instanceof Error ? error.message : "Unknown failure.",
          },
        );
        throw error;
      }
    }
    if (result.gated !== null) {
      await this.rpc.logEvent("scan.gated", this.environment, null, {
        date: result.date,
        reason: result.gated,
      });
    }
    await this.rpc.logEvent("scan.completed", this.environment, null, {
      date: result.date,
      scanned: result.scanned,
      candidates: result.candidates.length,
      skipped: result.skipped.length,
    });
  }

  async expirePendingCards(): Promise<number> {
    const expired = await this.rpc.expireCards();
    if (expired > 0) {
      logger.info({ expired }, "Expired approval cards");
    }
    return expired;
  }

  async notifyAlert(subject: string, message: string): Promise<void> {
    await this.notifier.sendAlert(this.environment, subject, message);
  }

  /** Issues a one-time token for a proposed card and emails it. */
  async notifyApproval(cardId: string): Promise<void> {
    const rawToken = signApprovalToken(
      cardId,
      this.approval.hmacSecret,
      this.config.card.expiryMinutes,
    );
    const [card] = await this.rpc.markTradeCardNotified(
      cardId,
      rawToken,
      this.config.card.expiryMinutes,
    );
    if (card === undefined) {
      throw new Error(`Notification RPC returned no card for ${cardId}.`);
    }
    await this.notifier.send(
      card,
      approvalUrl(this.approval.baseUrl, cardId, rawToken, "approve"),
      approvalUrl(this.approval.baseUrl, cardId, rawToken, "reject"),
    );
  }

  async createExitCard(proposal: ExitCardProposal): Promise<string | null> {
    if (
      !Number.isFinite(proposal.quantity) ||
      proposal.quantity <= 0 ||
      !Number.isFinite(proposal.referencePrice) ||
      proposal.referencePrice <= 0
    ) {
      throw new Error(
        "Exit card quantity and reference price must be positive.",
      );
    }

    const fields: CanonicalOrderFields = {
      ticker: proposal.ticker.toUpperCase(),
      side: "sell",
      quantity: proposal.quantity,
      entryType: "market",
      limitPrice: null,
      stopPrice: null,
      targetPrice: null,
    };
    const fingerprint = fingerprintOrder(fields);
    let cardId: string;
    try {
      cardId = await this.rpc.createTradeCard({
        p_ticker: fields.ticker,
        p_side: fields.side,
        p_quantity: fields.quantity,
        p_reference_price: proposal.referencePrice,
        p_entry_type: fields.entryType,
        p_limit_price: null,
        p_stop_price: null,
        p_target_price: null,
        p_max_loss_gbp: 0,
        p_setup_name: proposal.setupName,
        p_environment: this.environment,
        p_fingerprint: fingerprint,
        p_time_machine_odds: null,
        p_headlines: [],
      });
    } catch (error) {
      if (!(error instanceof SupabaseRpcError) || error.code !== "23505") {
        throw error;
      }
      await this.rpc.logEvent(
        "trade_card.exit_duplicate",
        this.environment,
        null,
        {
          ticker: fields.ticker,
          setup: proposal.setupName,
          reason: proposal.reason,
        },
      );
      return null;
    }

    await this.rpc.logEvent(
      "trade_card.exit_proposed",
      this.environment,
      cardId,
      {
        ticker: fields.ticker,
        quantity: fields.quantity,
        setup: proposal.setupName,
        fingerprint,
      },
    );

    await this.#saveSellEstimate(cardId, proposal);

    const rawToken = signApprovalToken(
      cardId,
      this.approval.hmacSecret,
      this.config.card.expiryMinutes,
    );
    const rows = await this.rpc.markTradeCardNotified(
      cardId,
      rawToken,
      this.config.card.expiryMinutes,
    );
    const card = rows[0];
    if (card === undefined) {
      throw new Error(`Notification RPC returned no card for ${cardId}.`);
    }
    try {
      await this.notifier.send(
        card,
        approvalUrl(this.approval.baseUrl, cardId, rawToken, "approve"),
        approvalUrl(this.approval.baseUrl, cardId, rawToken, "reject"),
      );
    } catch (error) {
      await this.rpc.logEvent(
        "trade_card.notification_failed",
        this.environment,
        cardId,
        { channel: "email", reason: "Email delivery failed." },
      );
      if (error instanceof NotificationDeliveryError) {
        logger.error(
          { cardId, ticker: card.ticker, error: error.message },
          "Exit-card notification failed",
        );
      }
      throw error;
    }
    await this.rpc.logEvent(
      "trade_card.exit_notified",
      this.environment,
      cardId,
      { to: this.approval.ownerEmail },
    );
    return cardId;
  }

  async #saveSellEstimate(
    cardId: string,
    { position, quantity, referencePrice, ticker }: ExitCardProposal,
  ): Promise<void> {
    if (this.sellEstimate === undefined || position === undefined) {
      return;
    }
    try {
      const gbpUsd = await this.sellEstimate.gbpUsd();
      const estimate =
        gbpUsd === undefined
          ? undefined
          : estimateSellPnlGbp(position, quantity, referencePrice, gbpUsd);
      if (estimate !== undefined) {
        await this.sellEstimate.save(cardId, estimate);
      }
    } catch (error) {
      // Display only: an exit card must never wait on this.
      logger.warn(
        {
          cardId,
          ticker,
          error: error instanceof Error ? error.message : String(error),
        },
        "Sell P&L estimate unavailable",
      );
    }
  }

  async #auditSkipped(skip: CandidateSkip, date: string): Promise<void> {
    await this.rpc.logEvent("candidate.skipped", this.environment, null, {
      date,
      ticker: skip.ticker,
      setup: skip.setup,
      stage: skip.stage,
      reason: skip.reason,
    });
  }

  async #createAndNotify(unparsedCandidate: Candidate): Promise<void> {
    const candidate = candidateSchema.parse(unparsedCandidate);
    let moverData: Json | undefined;
    if (candidate.environment !== this.environment) {
      throw new Error(
        `Candidate ${candidate.ticker} environment does not match the worker.`,
      );
    }
    if (candidate.candidateSource === "market_mover") {
      const now = Date.now();
      if (
        candidate.moverData === undefined ||
        !isFreshTimestamp(candidate.moverData.updatedAt, now) ||
        !isFreshTimestamp(candidate.moverData.quoteUpdatedAt, now)
      ) {
        await this.rpc.logEvent("candidate.skipped", this.environment, null, {
          ticker: candidate.ticker,
          setup: candidate.setup,
          stage: "market-movers",
          reason: "Market-mover data became stale before card creation.",
        });
        return;
      }
      const clock = await this.marketClock.marketClock(
        formatNewYorkTime(new Date(now)),
        process.cwd(),
      );
      const currentTime = formatNewYorkTime(new Date());
      if (
        !clock.calendar_known ||
        !clock.open ||
        clock.closes === undefined ||
        !/^\d{2}:\d{2}$/.test(clock.closes) ||
        currentTime.slice(0, 10) !== clock.date ||
        currentTime.slice(11, 16) >= clock.closes
      ) {
        await this.rpc.logEvent("candidate.skipped", this.environment, null, {
          ticker: candidate.ticker,
          setup: candidate.setup,
          stage: "market-movers",
          reason: "Market-mover cards require an open regular market.",
        });
        return;
      }
      if (
        !isFreshTimestamp(candidate.moverData.updatedAt) ||
        !isFreshTimestamp(candidate.moverData.quoteUpdatedAt)
      ) {
        await this.rpc.logEvent("candidate.skipped", this.environment, null, {
          ticker: candidate.ticker,
          setup: candidate.setup,
          stage: "market-movers",
          reason: "Market-mover data became stale before card creation.",
        });
        return;
      }
      moverData = {
        source: "Massive",
        session: "regular",
        session_date: clock.date,
        session_close: clock.closes,
        price: candidate.moverData.price,
        change_pct: candidate.moverData.changePct,
        volume: candidate.moverData.volume,
        updated_at: new Date(candidate.moverData.updatedAt).toISOString(),
        quote_updated_at: new Date(
          candidate.moverData.quoteUpdatedAt,
        ).toISOString(),
      };
    }

    const orderFields = canonicalOrderFields(candidate, this.config);
    const fingerprint = fingerprintOrder(orderFields);
    const headlines = candidate.news
      .slice()
      .sort((left, right) => {
        if (left.important !== right.important) {
          return left.important ? -1 : 1;
        }
        if (left.new !== right.new) {
          return left.new ? -1 : 1;
        }
        return (right.time ?? "").localeCompare(left.time ?? "");
      })
      .slice(0, 3)
      .map((item) => ({
        title: item.title,
        source: item.source,
        ticker: item.ticker,
        url: item.link,
        time: item.time,
      })) as Json;

    let cardId: string;
    try {
      cardId = await this.rpc.createTradeCard(
        {
          p_ticker: candidate.ticker,
          p_side: orderFields.side,
          p_quantity: orderFields.quantity,
          p_reference_price: candidate.entryPrice,
          p_entry_type: orderFields.entryType,
          p_limit_price: orderFields.limitPrice,
          p_stop_price: orderFields.stopPrice,
          p_target_price: orderFields.targetPrice,
          p_max_loss_gbp: roundMoney(candidate.maxLossGbp),
          p_setup_name: candidate.setup,
          p_environment: this.environment,
          p_fingerprint: fingerprint,
          p_time_machine_odds: roundMoney(candidate.timeMachineOdds * 100),
          p_headlines: headlines,
        },
        moverData,
      );
    } catch (error) {
      if (!(error instanceof SupabaseRpcError) || error.code !== "23505") {
        throw error;
      }
      await this.rpc.logEvent("candidate.duplicate", this.environment, null, {
        ticker: candidate.ticker,
        setup: candidate.setup,
      });
      return;
    }
    await this.rpc.logEvent(
      "candidate.card_created",
      this.environment,
      cardId,
      {
        ticker: candidate.ticker,
        setup: candidate.setup,
        fingerprint,
      },
    );
    const rawToken = signApprovalToken(
      cardId,
      this.approval.hmacSecret,
      this.config.card.expiryMinutes,
    );
    const rows = await this.rpc.markTradeCardNotified(
      cardId,
      rawToken,
      this.config.card.expiryMinutes,
    );
    const card = rows[0];
    if (card === undefined) {
      throw new Error(`Notification RPC returned no card for ${cardId}.`);
    }
    const approveUrl = approvalUrl(
      this.approval.baseUrl,
      cardId,
      rawToken,
      "approve",
    );
    const rejectUrl = approvalUrl(
      this.approval.baseUrl,
      cardId,
      rawToken,
      "reject",
    );

    try {
      await this.notifier.send(card, approveUrl, rejectUrl);
    } catch (error) {
      await this.rpc.logEvent(
        "trade_card.notification_failed",
        this.environment,
        cardId,
        { channel: "email", reason: "Email delivery failed." },
      );
      if (error instanceof NotificationDeliveryError) {
        logger.error(
          { cardId, ticker: card.ticker, error: error.message },
          "Trade-card notification failed",
        );
      }
      throw error;
    }
    await this.rpc.logEvent("trade_card.email_sent", this.environment, cardId, {
      to: this.approval.ownerEmail,
    });
  }
}

export function canonicalOrderFields(
  candidate: Candidate,
  config: BotConfig,
): CanonicalOrderFields {
  return {
    ticker: candidate.ticker.toUpperCase(),
    side: "buy",
    quantity: candidate.quantity,
    entryType: config.order.entryType,
    limitPrice:
      config.order.entryType === "limit" ? candidate.entryPrice : null,
    stopPrice: candidate.stopPrice,
    targetPrice: candidate.targetPrice,
  };
}

export function fingerprintOrder(fields: CanonicalOrderFields): string {
  return createHash("sha256")
    .update(canonicalJson(fields), "utf8")
    .digest("hex");
}

export function fingerprintStopChange(fields: StopChangeFields): string {
  return createHash("sha256")
    .update(canonicalJson({ kind: "stop_replace", ...fields }), "utf8")
    .digest("hex");
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value) ?? "null";
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(",")}}`;
}

export function signApprovalToken(
  cardId: string,
  secret: string,
  expiresInMinutes: number,
  nowMs = Date.now(),
): string {
  if (Buffer.byteLength(secret, "utf8") < 32) {
    throw new Error("APPROVAL_HMAC_SECRET must contain at least 32 bytes.");
  }
  const payload = Buffer.from(
    JSON.stringify({
      cardId,
      expiresAt: nowMs + expiresInMinutes * 60_000,
      nonce: randomBytes(32).toString("base64url"),
    }),
  ).toString("base64url");
  const signature = createHmac("sha256", secret)
    .update(payload, "utf8")
    .digest("base64url");
  return `${payload}.${signature}`;
}

export function approvalUrl(
  baseUrl: string,
  cardId: string,
  token: string,
  action: "approve" | "reject",
): string {
  const url = new URL(baseUrl);
  url.searchParams.set("cardId", cardId);
  url.searchParams.set("token", token);
  url.searchParams.set("action", action);
  return url.toString();
}

export function validateApprovalConfiguration(
  config: ApprovalCardConfiguration,
): void {
  let url: URL;
  try {
    url = new URL(config.baseUrl);
  } catch (cause) {
    throw new Error("APPROVAL_BASE_URL must be a valid absolute URL.", {
      cause,
    });
  }
  if (
    url.protocol !== "https:" &&
    !(
      url.protocol === "http:" &&
      ["localhost", "127.0.0.1"].includes(url.hostname)
    )
  ) {
    throw new Error("APPROVAL_BASE_URL must use HTTPS outside localhost.");
  }
  if (Buffer.byteLength(config.hmacSecret, "utf8") < 32) {
    throw new Error("APPROVAL_HMAC_SECRET must contain at least 32 bytes.");
  }
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(config.ownerEmail)) {
    throw new Error("OWNER_EMAIL must be a valid email address.");
  }
}

export function loadApprovalCardConfiguration(
  environment: NodeJS.ProcessEnv = process.env,
): ApprovalCardConfiguration {
  const baseUrl = requiredValue(environment, "APPROVAL_BASE_URL");
  const hmacSecret = requiredValue(environment, "APPROVAL_HMAC_SECRET");
  const ownerEmail = requiredValue(environment, "OWNER_EMAIL");
  const config = { baseUrl, hmacSecret, ownerEmail };
  validateApprovalConfiguration(config);
  return config;
}

function roundMoney(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function requiredValue(environment: NodeJS.ProcessEnv, name: string): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Set ${name} to enable trade-card approvals.`);
  }
  return value.trim();
}
