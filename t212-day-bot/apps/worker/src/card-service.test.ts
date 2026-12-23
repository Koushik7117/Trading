import { createHmac } from "node:crypto";
import type { BotConfig, BotRpcApi, TradeCardRow } from "@t212/core";
import { loadBotConfig } from "@t212/core";
import { describe, expect, it, vi } from "vitest";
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

const config = loadBotConfig();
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
