import { createHmac } from "node:crypto";
import type { BotConfig, BotRpcApi, TradeCardRow } from "@t212/core";
import { loadBotConfig } from "@t212/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CandidateCardService,
  canonicalJson,
  fingerprintOrder,
  signApprovalToken,
} from "./card-service.js";
import type { Candidate } from "./pack-schemas.js";
import {
  createNotifier,
  EmailNotifier,
  type MailTransport,
  type Notifier,
  NotificationDeliveryError,
  NotificationConfigurationError,
} from "./notifier.js";
import { formatNewYorkTime } from "./scheduler.js";

const config = loadBotConfig();
afterEach(() => vi.useRealTimers());
const approval = {
  baseUrl: "https://bot.example/approve",
  hmacSecret: "a-unit-test-secret-that-is-at-least-32-bytes",
  ownerEmail: "owner@example.test",
};

const candidate: Candidate = {
  ticker: "TSLA",
  setup: "orb",
  date: "2026-10-19",
  entryPrice: 364.18,
  stopPrice: 358.32,
  targetPrice: 375.9,
  quantity: 1,
  riskPerShareUsd: 5.86,
  maxLossUsd: 5.86,
  maxLossGbp: 4.5076923077,
  gbpUsdRate: 1.3,
  timeMachineOdds: 0.0348,
  news: [
    {
      id: "n1",
      source: "Fixture Wire",
      kind: "headline",
      ticker: "TSLA",
      title: "<Breakout> & news",
      summary: null,
      link: "https://news.example/story",
      time: "2026-10-19T13:00:00Z",
      new: true,
      important: true,
    },
  ],
  environment: "demo",
  dataSource: "offline-fixture",
};

const baseCard: TradeCardRow = {
  id: "00000000-0000-4000-8000-000000000001",
  ticker: "TSLA",
  side: "buy",
  quantity: 1,
  reference_price: 364.18,
  entry_type: "limit",
  limit_price: 364.18,
  stop_price: 358.32,
  target_price: 375.9,
  max_loss_gbp: 4.51,
  setup_name: "orb",
  candidate_source: "watchlist",
  mover_data: null,
  time_machine_odds: 3.48,
  headlines: [
    {
      title: "<Breakout> & news",
      source: "Fixture Wire",
      url: "https://news.example/story",
      ticker: "TSLA",
      time: "2026-10-19T13:00:00Z",
    },
  ],
  environment: "demo",
  expires_at: "2026-10-19T14:20:00.000Z",
  fingerprint: "a".repeat(64),
  status: "notified",
  candidate_date: "2026-10-19",
  created_at: "2026-10-19T14:15:00.000Z",
  updated_at: "2026-10-19T14:15:00.000Z",
};

function makeRpc(overrides: Partial<BotRpcApi> = {}): BotRpcApi {
  const methods: BotRpcApi = {
    configureOwnerEmail: async () => true,
    getWatchlist: async () => [],
    setWatchlistTicker: async () => ({
      ticker: "TSLA",
      enabled: true,
      created_at: baseCard.created_at,
      updated_at: baseCard.updated_at,
    }),
    createTradeCard: async () => baseCard.id,
    markTradeCardNotified: async () => [baseCard],
    expireCards: async () => 0,
    getCardForApproval: async () => [baseCard],
    decideCard: async () => [baseCard],
    claimApprovedCard: async () => [baseCard],
    getDashboardCards: async () => [],
    getDashboardPositions: async () => [],
    syncDashboardPositions: async () => true,
    isSupportedTicker: async () => true,
    syncSupportedTickers: async () => true,
    recordOrder: async () => "order-id",
    updateDayState: async () => [],
    initializeDayState: async () => [],
    updateDailyRisk: async () => [],
    haltDay: async () => true,
    getDayState: async () => [],
    getExecutionCards: async () => [],
    beginExecutionIntent: async () => [],
    updateExecutionIntent: async () => [],
    getExecutionIntents: async () => [],
    failTradeCard: async () => true,
    setKillSwitch: async () => true,
    getKillSwitch: async () => false,
    setSafetyChecks: async () => true,
    getSafetyChecks: async () => true,
    logEvent: async () => "audit-id",
    getOrders: async () => [],
    getAuditLog: async () => [],
    purgeExpiredRecords: async () => ({}),
  };
  return { ...methods, ...overrides };
}

describe("approval card service", () => {
  it("fingerprints canonical order fields independent of object key order", () => {
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(
      fingerprintOrder({
        ticker: "TSLA",
        side: "buy",
        quantity: 1,
        entryType: "limit",
        limitPrice: 364.18,
        stopPrice: 358.32,
        targetPrice: 375.9,
      }),
    ).toMatch(/^[a-f0-9]{64}$/);
    expect(
      fingerprintOrder({
        targetPrice: 375.9,
        stopPrice: 358.32,
        limitPrice: 364.18,
        entryType: "limit",
        quantity: 1,
        side: "buy",
        ticker: "TSLA",
      }),
    ).toBe(
      fingerprintOrder({
        ticker: "TSLA",
        side: "buy",
        quantity: 1,
        entryType: "limit",
        limitPrice: 364.18,
        stopPrice: 358.32,
        targetPrice: 375.9,
      }),
    );
  });

  it("signs a unique expiring approval token", () => {
    const now = 1_800_000_000_000;
    const token = signApprovalToken(baseCard.id, approval.hmacSecret, 5, now);
    const [payload, signature] = token.split(".");
    expect(payload).toBeDefined();
    expect(signature).toBeDefined();
    expect(signature).toBe(
      createHmac("sha256", approval.hmacSecret)
        .update(payload ?? "", "utf8")
        .digest("base64url"),
    );
    expect(
      JSON.parse(Buffer.from(payload ?? "", "base64url").toString()),
    ).toMatchObject({
      cardId: baseCard.id,
      expiresAt: now + 5 * 60_000,
    });
    expect(
      signApprovalToken(baseCard.id, approval.hmacSecret, 5, now),
    ).not.toBe(token);
  });

  it("creates an idempotent-data card, stores only a signed-token hash, and sends authenticated-page links", async () => {
    const calls: string[] = [];
    let tokenSeen = "";
    let createArgs: Parameters<BotRpcApi["createTradeCard"]>[0] | undefined;
    const rpc = makeRpc({
      createTradeCard: async (args) => {
        calls.push("create");
        createArgs = args;
        return baseCard.id;
      },
      logEvent: async () => {
        calls.push("audit");
        return "audit-id";
      },
      markTradeCardNotified: async (_cardId, rawToken) => {
        calls.push("notified");
        tokenSeen = rawToken;
        return [baseCard];
      },
    });
    const send = vi.fn<Notifier["send"]>(async (...args) => {
      expect(args).toHaveLength(3);
      calls.push("email");
    });
    const service = new CandidateCardService(
      rpc,
      { send, sendAlert: async () => undefined } satisfies Notifier,
      config,
      "demo",
      approval,
    );

    await service.processCycle({
      date: candidate.date,
      scanned: ["TSLA"],
      candidates: [candidate],
      skipped: [],
      gated: null,
    });

    expect(createArgs).toMatchObject({
      p_ticker: "TSLA",
      p_side: "buy",
      p_quantity: 1,
      p_reference_price: 364.18,
      p_entry_type: "limit",
      p_limit_price: 364.18,
      p_max_loss_gbp: 4.51,
      p_time_machine_odds: 3.48,
      p_environment: "demo",
    });
    expect(createArgs?.p_fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(tokenSeen).toContain(".");
    expect(send).toHaveBeenCalledOnce();
    const [sentCard, approveLink, rejectLink] = send.mock.calls[0] ?? [];
    expect(sentCard).toEqual(baseCard);
    expect(approveLink).toContain("action=approve");
    expect(rejectLink).toContain("action=reject");
    expect(approveLink).toContain(encodeURIComponent(tokenSeen));
    expect(calls.indexOf("notified")).toBeLessThan(calls.indexOf("email"));
  });

  it("records notification failure and propagates delivery errors", async () => {
    const logEvent = vi.fn(async () => "audit-id");
    const service = new CandidateCardService(
      makeRpc({ logEvent }),
      {
        send: async () => {
          throw new NotificationDeliveryError(
            "Email delivery failed.",
            baseCard.id,
          );
        },
        sendAlert: async () => undefined,
      },
      config,
      "demo",
      approval,
    );

    await expect(
      service.processCycle({
        date: candidate.date,
        scanned: [],
        candidates: [candidate],
        skipped: [],
        gated: null,
      }),
    ).rejects.toThrow("Email delivery failed.");
    expect(logEvent).toHaveBeenCalledWith(
      "trade_card.notification_failed",
      "demo",
      baseCard.id,
      { channel: "email", reason: "Email delivery failed." },
    );
  });

  it("creates and notifies a separately approved exit card", async () => {
    let args: Parameters<BotRpcApi["createTradeCard"]>[0] | undefined;
    const auditEvents: string[] = [];
    const send = vi.fn<Notifier["send"]>(async () => undefined);
    const service = new CandidateCardService(
      makeRpc({
        createTradeCard: async (value) => {
          args = value;
          return baseCard.id;
        },
        logEvent: async (eventType) => {
          auditEvents.push(eventType);
          return "audit-id";
        },
      }),
      { send, sendAlert: async () => undefined },
      config,
      "demo",
      approval,
    );

    await expect(
      service.createExitCard({
        ticker: "TSLA",
        quantity: 2,
        referencePrice: 100,
        setupName: "target-exit",
        reason: "The target was reached.",
      }),
    ).resolves.toBe(baseCard.id);

    expect(args).toMatchObject({
      p_ticker: "TSLA",
      p_side: "sell",
      p_quantity: 2,
      p_reference_price: 100,
      p_entry_type: "market",
      p_max_loss_gbp: 0,
      p_setup_name: "target-exit",
    });
    expect(send).toHaveBeenCalledOnce();
    expect(auditEvents).toContain("trade_card.exit_proposed");
    expect(auditEvents).toContain("trade_card.exit_notified");
  });

  it("stores the sell estimate before notifying, and never blocks on it", async () => {
    const calls: string[] = [];
    const save = vi.fn(async () => {
      calls.push("estimate");
      return true;
    });
    const gbpUsd = vi.fn(async () => 1.25);
    const service = new CandidateCardService(
      makeRpc({
        markTradeCardNotified: async () => {
          calls.push("notified");
          return [baseCard];
        },
      }),
      { send: async () => undefined, sendAlert: async () => undefined },
      config,
      "demo",
      approval,
      undefined,
      { gbpUsd, save },
    );
    const proposal = {
      ticker: "TSLA",
      quantity: 1,
      referencePrice: 110,
      setupName: "flat-by-close" as const,
      reason: "Flat by close.",
      position: {
        instrument: { currency: "USD", ticker: "TSLA_US_EQ" },
        quantity: 1,
        walletImpact: { currency: "GBP", totalCost: 75 },
      } as never,
    };

    await service.createExitCard(proposal);
    expect(save).toHaveBeenCalledWith(baseCard.id, 13);
    expect(calls).toEqual(["estimate", "notified"]);

    gbpUsd.mockRejectedValueOnce(new Error("quote unavailable"));
    await expect(service.createExitCard(proposal)).resolves.toBe(baseCard.id);
  });

  it("creates mover cards only for fresh data while the regular market is open", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-19T13:15:00Z"));
    const today = formatNewYorkTime(new Date()).slice(0, 10);
    const createTradeCard = vi.fn<BotRpcApi["createTradeCard"]>(
      async () => baseCard.id,
    );
    const logEvent = vi.fn<BotRpcApi["logEvent"]>(async () => "audit-id");
    const clock = {
      marketClock: vi.fn(async () => ({
        now_new_york: "2026-10-19 09:00",
        date: today,
        calendar_known: true,
        open: false,
        closes: "16:00",
        reason: "before the open",
      })),
    };
    const service = new CandidateCardService(
      makeRpc({ createTradeCard, logEvent }),
      { send: async () => undefined, sendAlert: async () => undefined },
      config,
      "demo",
      approval,
      clock,
    );
    const mover = {
      ...candidate,
      candidateSource: "market_mover" as const,
      moverData: {
        price: 250,
        changePct: 8,
        volume: 100_000,
        updatedAt: Date.now(),
        quoteUpdatedAt: Date.now(),
      },
    };
    const cycle = {
      date: candidate.date,
      scanned: ["TSLA"],
      candidates: [mover],
      skipped: [],
      gated: null,
    };
    await service.processCycle(cycle);
    expect(createTradeCard).not.toHaveBeenCalled();
    expect(logEvent).toHaveBeenCalledWith(
      "candidate.skipped",
      "demo",
      null,
      expect.objectContaining({
        reason: "Market-mover cards require an open regular market.",
      }),
    );
    clock.marketClock.mockResolvedValue({
      now_new_york: "2026-10-19 09:45",
      date: today,
      calendar_known: true,
      open: true,
      closes: "16:00",
      reason: "regular session",
    });
    vi.setSystemTime(new Date("2026-10-19T13:45:00Z"));
    mover.moverData.updatedAt = Date.now();
    mover.moverData.quoteUpdatedAt = Date.now();
    await service.processCycle(cycle);
    expect(createTradeCard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ source: "Massive", change_pct: 8 }),
    );
    createTradeCard.mockClear();
    await service.processCycle({
      ...cycle,
      candidates: [
        {
          ...mover,
          moverData: { ...mover.moverData, updatedAt: Date.now() - 180_000 },
        },
      ],
    });
    expect(createTradeCard).not.toHaveBeenCalled();
    await service.processCycle({
      ...cycle,
      candidates: [
        {
          ...mover,
          moverData: {
            ...mover.moverData,
            quoteUpdatedAt: Date.now() - 180_000,
          },
        },
      ],
    });
    expect(createTradeCard).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-10-19T17:00:00Z"));
    clock.marketClock.mockResolvedValue({
      now_new_york: "2026-10-19 13:00",
      date: today,
      calendar_known: true,
      open: true,
      closes: "13:00",
      reason: "regular session",
    });
    mover.moverData.updatedAt = Date.now();
    mover.moverData.quoteUpdatedAt = Date.now();
    await service.processCycle(cycle);
    expect(createTradeCard).not.toHaveBeenCalled();
  });

  it("expires cards through the audited worker RPC", async () => {
    const expireCards = vi.fn(async () => 2);
    const service = new CandidateCardService(
      makeRpc({ expireCards }),
      { send: async () => undefined, sendAlert: async () => undefined },
      config,
      "demo",
      approval,
    );
    await expect(service.expirePendingCards()).resolves.toBe(2);
    expect(expireCards).toHaveBeenCalledOnce();
  });
});

describe("email notifier", () => {
  it("shows and escapes company names in order and stop-change emails", async () => {
    const sent: Parameters<MailTransport["sendMail"]>[0][] = [];
    const notifier = new EmailNotifier(
      "worker@example.test",
      "owner@example.test",
      {
        sendMail: async (message) => sent.push(message),
      },
    );
    const namedCard = { ...baseCard, instrument_name: "Tesla & Co." };
    await notifier.send(
      namedCard,
      "https://bot.example/approve",
      "https://bot.example/reject",
    );
    await notifier.send(
      { ...namedCard, card_kind: "stop_replace" },
      "https://bot.example/approve",
      "https://bot.example/reject",
    );
    for (const message of sent) {
      expect(message.text).toContain("TSLA — Tesla & Co.");
      expect(message.html).toContain("TSLA — Tesla &amp; Co.");
    }
  });

  it("clearly labels a market-mover approval email", async () => {
    const sent: Parameters<MailTransport["sendMail"]>[0][] = [];
    const notifier = new EmailNotifier(
      "worker@example.test",
      "owner@example.test",
      {
        sendMail: async (message) => sent.push(message),
      },
    );
    await notifier.send(
      { ...baseCard, candidate_source: "market_mover" },
      "https://bot.example/approve",
      "https://bot.example/reject",
    );
    expect(sent[0]?.subject).toContain("[MARKET MOVER]");
    expect(sent[0]?.html).toContain("MARKET MOVER");
  });

  it("uses SMTP_FROM as the sender, separately from SMTP authentication", () => {
    const notifier = EmailNotifier.fromEnvironment({
      SMTP_HOST: "smtp.resend.com",
      SMTP_PORT: "465",
      SMTP_USER: "resend",
      SMTP_PASS: "test-api-key",
      SMTP_FROM: "T212 Day Bot <onboarding@resend.dev>",
      OWNER_EMAIL: "owner@example.test",
    });

    expect(notifier.from).toBe("T212 Day Bot <onboarding@resend.dev>");
    expect(notifier.to).toBe("owner@example.test");
  });

  it("requires a separate SMTP_FROM address", () => {
    expect(() =>
      EmailNotifier.fromEnvironment({
        SMTP_HOST: "smtp.resend.com",
        SMTP_PORT: "465",
        SMTP_USER: "resend",
        SMTP_PASS: "test-api-key",
        OWNER_EMAIL: "owner@example.test",
      }),
    ).toThrow(/SMTP_FROM/);
  });

  it("sends a demo-labeled email with explicit review links and escaped headlines", async () => {
    const sent: Parameters<MailTransport["sendMail"]>[0][] = [];
    const transport: MailTransport = {
      sendMail: async (message) => {
        sent.push(message);
      },
    };
    const notifier = new EmailNotifier(
      "worker@example.test",
      "owner@example.test",
      transport,
    );
    await notifier.send(
      baseCard,
      "https://bot.example/approve?a=1",
      "https://bot.example/approve?a=2",
    );

    expect(sent).toHaveLength(1);
    const message = sent[0];
    expect(message?.subject).toContain("[DEMO]");
    const html = message?.html;
    if (typeof html !== "string") {
      throw new Error("Expected the approval email to contain HTML.");
    }
    expect(message?.text).toContain("Expires\t19-10-2026 15:20:00");
    expect(message?.text).toContain("\u2713 Approve:");
    expect(message?.text).toContain("\u2717 Reject:");
    expect(html).toContain(">BUY 1 TSLA</p>");
    expect(html).toContain('<table role="presentation"');
    expect(html).toContain("19-10-2026 15:20:00");
    expect(html).toContain("&#10003; Approve");
    expect(html).toContain("&#10007; Reject");
    expect(html).toContain("&lt;Breakout&gt; &amp; news");
    expect(html).toContain("not financial advice");
    expect(html.lastIndexOf("Approve")).toBeGreaterThan(
      html.indexOf("not financial advice"),
    );
    expect(html.lastIndexOf("Reject")).toBeGreaterThan(
      html.indexOf("not financial advice"),
    );
  });

  it("sends safety alerts with an environment label", async () => {
    const sent: Parameters<MailTransport["sendMail"]>[0][] = [];
    const notifier = new EmailNotifier(
      "worker@example.test",
      "owner@example.test",
      { sendMail: async (message) => sent.push(message) },
    );

    await notifier.sendAlert("demo", "Daily loss limit", "Trading halted.");

    expect(sent[0]?.subject).toBe("[DEMO] T212 safety alert: Daily loss limit");
    expect(sent[0]?.text).toContain("Trading halted.");
  });

  it("fails clearly when Telegram is configured but not enabled", () => {
    const telegramConfig: BotConfig = {
      ...config,
      notify: { channels: ["telegram"] },
    };
    expect(() => createNotifier(telegramConfig)).toThrow(
      NotificationConfigurationError,
    );
    expect(() => createNotifier(telegramConfig)).toThrow(/not enabled/i);
  });
});
