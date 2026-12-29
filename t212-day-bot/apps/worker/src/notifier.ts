import nodemailer, { type SendMailOptions } from "nodemailer";
import type { BotConfig, TradeCardRow, TradingEnvironment } from "@t212/core";
import type { Json } from "@t212/core";
import { formatInstrumentLabel, readMoverData } from "@t212/core";

export interface Notifier {
  send(
    card: TradeCardRow,
    approveUrl: string,
    rejectUrl: string,
  ): Promise<void>;
  sendAlert(
    environment: TradingEnvironment,
    subject: string,
    message: string,
  ): Promise<void>;
}

export interface MailTransport {
  sendMail(message: SendMailOptions): Promise<unknown>;
}

export class NotificationConfigurationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotificationConfigurationError";
  }
}

export class NotificationDeliveryError extends Error {
  constructor(
    message: string,
    readonly cardId: string | null,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "NotificationDeliveryError";
  }
}

export class EmailNotifier implements Notifier {
  readonly #transport: MailTransport;

  constructor(
    readonly from: string,
    readonly to: string,
    transport: MailTransport,
  ) {
    this.#transport = transport;
  }

  static fromEnvironment(environment: NodeJS.ProcessEnv): EmailNotifier {
    const host = requiredEnvironmentValue(environment, "SMTP_HOST");
    const portText = requiredEnvironmentValue(environment, "SMTP_PORT");
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new NotificationConfigurationError(
        "SMTP_PORT must be an integer between 1 and 65535.",
      );
    }

    const from = requiredEnvironmentValue(environment, "SMTP_FROM");
    const user = requiredEnvironmentValue(environment, "SMTP_USER");
    const pass = requiredEnvironmentValue(environment, "SMTP_PASS");
    const ownerEmail = requiredEnvironmentValue(environment, "OWNER_EMAIL");
    const rejectUnauthorized =
      environment.SMTP_TLS_REJECT_UNAUTHORIZED?.trim().toLowerCase() !==
      "false";
    const transport = nodemailer.createTransport({
      host,
      port,
      secure: port === 465,
      auth: { user, pass },
      tls: { rejectUnauthorized },
      connectionTimeout: 15_000,
      greetingTimeout: 15_000,
      socketTimeout: 15_000,
    });
    return new EmailNotifier(from, ownerEmail, {
      sendMail: (message) => transport.sendMail(message),
    });
  }

  async send(
    card: TradeCardRow,
    approveUrl: string,
    rejectUrl: string,
  ): Promise<void> {
    if (card.card_kind === "stop_replace") {
      await this.#sendStopChange(card, approveUrl, rejectUrl);
      return;
    }
    const environment = card.environment.toUpperCase();
    const instrument = formatInstrumentLabel(card.ticker, card.instrument_name);
    const moverLabel =
      card.candidate_source === "market_mover" ? " [MARKET MOVER]" : "";
    const subject = `[${environment}]${moverLabel} T212 trade approval: ${instrument} ${card.setup_name}`;
    const headlineText = extractHeadlines(card.headlines)
      .map((headline) => `- ${headline.title} (${headline.source})`)
      .join("\n");
    const details: [string, string][] = [
      ["Reference price", formatMoney(card.reference_price)],
      ...(card.side === "sell"
        ? ([
            [
              "Estimated unrealised P&L at reference",
              formatEstimatedPnl(card.estimated_pnl_gbp),
            ],
          ] satisfies [string, string][])
        : []),
      [
        "Entry",
        `${card.entry_type}${card.limit_price === null ? "" : ` at ${formatMoney(card.limit_price)}`}`,
      ],
      ["Stop", formatMaybeMoney(card.stop_price)],
      ["Target", formatMaybeMoney(card.target_price)],
      ["Maximum loss", `£${card.max_loss_gbp.toFixed(2)}`],
      ["Time Machine target odds", formatMaybeOdds(card.time_machine_odds)],
      ["Setup", card.setup_name],
      [
        "Expires",
        card.expires_at === null ? "unknown" : formatEmailDate(card.expires_at),
      ],
    ];
    const mover = readMoverData(card.mover_data);
    if (card.candidate_source === "market_mover" && mover !== null) {
      details.push(
        ["Mover source", mover.source],
        ["Mover session", mover.session],
        ["Mover snapshot price", formatMoney(mover.price)],
        ["Mover change", `${mover.change_pct.toFixed(2)}%`],
        ["Mover volume", mover.volume.toLocaleString("en-GB")],
        ["Mover updated (London)", formatEmailDate(mover.updated_at)],
      );
    } else if (card.candidate_source === "market_mover") {
      details.push(["Mover snapshot", "Unavailable"]);
    }
    const text = [
      `${environment} trade approval requested`,
      ...(moverLabel ? ["MARKET MOVER"] : []),
      `${card.side.toUpperCase()} ${card.quantity} ${instrument}`,
      "",
      "Trade details:",
      ...details.map(([label, value]) => `${label}\t${value}`),
      "",
      headlineText ? `Top headlines:\n${headlineText}\n` : "",
      "This software reads delayed public data and does arithmetic; it is not financial advice. Most day traders lose money.",
      "",
      `\u2713 Approve: ${approveUrl}`,
      `\u2717 Reject: ${rejectUrl}`,
    ]
      .filter(Boolean)
      .join("\n");

    const headlines = extractHeadlines(card.headlines);
    const headlinesHtml = headlines.length
      ? `<ul>${headlines.map((headline) => `<li>${escapeHtml(headline.title)} (${escapeHtml(headline.source)})</li>`).join("")}</ul>`
      : "<p>No headlines were returned.</p>";
    const detailsHtml = details
      .map(
        ([label, value]) =>
          `<tr><th scope="row" style="padding:10px 12px;border-bottom:1px solid #d8e0e6;text-align:left;color:#536572;font-weight:600">${escapeHtml(label)}</th><td style="padding:10px 12px;border-bottom:1px solid #d8e0e6;text-align:right;color:#18232d">${escapeHtml(value)}</td></tr>`,
      )
      .join("");
    const html = `<main style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#18232d">
      <h1 style="margin:0 0 16px;font-size:24px;color:#18232d">[${escapeHtml(environment)}] Trade approval requested</h1>
      ${moverLabel ? '<p style="display:inline-block;padding:6px 12px;border-radius:20px;background:#fff0b3;color:#573900;font-weight:700">MARKET MOVER</p>' : ""}
      <p style="margin:0 0 24px;padding:18px 20px;border-radius:8px;background:#d9f99d;color:#173b08;font-size:30px;font-weight:700;line-height:1.2;text-align:center">${escapeHtml(card.side.toUpperCase())} ${escapeHtml(String(card.quantity))} ${escapeHtml(instrument)}</p>
      <h2 style="margin:0 0 8px;font-size:18px">Trade details</h2>
      <table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 24px">${detailsHtml}</table>
      <h2>Top headlines</h2>${headlinesHtml}
      <p>This software reads delayed public data and does arithmetic; it is not financial advice. Most day traders lose money.</p>
      <p style="margin:28px 0 0">
        <a href="${escapeHtml(approveUrl)}" style="display:inline-block;margin:0 10px 8px 0;padding:13px 18px;border-radius:6px;background:#16834b;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none">&#10003; Approve</a>
        <a href="${escapeHtml(rejectUrl)}" style="display:inline-block;margin:0 0 8px;padding:13px 18px;border-radius:6px;background:#b42332;color:#ffffff;font-size:16px;font-weight:700;text-decoration:none">&#10007; Reject</a>
      </p>
    </main>`;

    try {
      await this.#transport.sendMail({
        from: this.from,
        to: this.to,
        subject,
        text,
        html,
      });
    } catch (cause) {
      throw new NotificationDeliveryError(
        `Could not deliver the approval email for card ${card.id}.`,
        card.id,
        { cause },
      );
    }
  }

  async #sendStopChange(
    card: TradeCardRow,
    approveUrl: string,
    rejectUrl: string,
  ): Promise<void> {
    const environment = card.environment.toUpperCase();
    const change = `${formatMaybeMoney(card.previous_stop_price ?? null)} → ${formatMaybeMoney(card.stop_price)}`;
    const instrument = formatInstrumentLabel(card.ticker, card.instrument_name);
    const headline = `RAISE STOP ${card.quantity} ${instrument} ${change}`;
    const market = stopChangeMarket(card.stop_change);
    const details: [string, string][] = [
      ["Current stop", formatMaybeMoney(card.previous_stop_price ?? null)],
      ["New stop", formatMaybeMoney(card.stop_price)],
      ["Target", formatMaybeMoney(card.target_price)],
      ["Fill price", formatMaybeMoney(market.fill_price)],
      ["Last trade (IEX)", formatMaybeMoney(market.trade_price)],
      [
        "Bid / ask (IEX)",
        `${formatMaybeMoney(market.bid)} / ${formatMaybeMoney(market.ask)}`,
      ],
      [
        "Expires",
        card.expires_at === null ? "unknown" : formatEmailDate(card.expires_at),
      ],
    ];
    const statement =
      "Approving cancels the current stop and places the new one. If the new stop cannot be placed, the old stop is restored. This never sells at market. The position is briefly unprotected during the change, and a fast or gapping price can fill below a stop.";
    const text = [
      `${environment} stop change approval requested`,
      headline,
      "",
      ...details.map(([label, value]) => `${label}\t${value}`),
      "",
      statement,
      "",
      `\u2713 Approve: ${approveUrl}`,
      `\u2717 Reject: ${rejectUrl}`,
    ].join("\n");
    const rows = details
      .map(
        ([label, value]) =>
          `<tr><th scope="row" style="padding:10px 12px;border-bottom:1px solid #d8e0e6;text-align:left;color:#536572">${escapeHtml(label)}</th><td style="padding:10px 12px;border-bottom:1px solid #d8e0e6;text-align:right">${escapeHtml(value)}</td></tr>`,
      )
      .join("");
    const html = `<main style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#18232d">
      <h1 style="font-size:24px">[${escapeHtml(environment)}] Stop change approval requested</h1>
      <p style="padding:18px 20px;border-radius:8px;background:#fff0b3;color:#573900;font-size:24px;font-weight:700;text-align:center">${escapeHtml(headline)}</p>
      <table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 24px">${rows}</table>
      <p>${escapeHtml(statement)}</p>
      <p style="margin:28px 0 0">
        <a href="${escapeHtml(approveUrl)}" style="display:inline-block;margin:0 10px 8px 0;padding:13px 18px;border-radius:6px;background:#16834b;color:#ffffff;font-weight:700;text-decoration:none">&#10003; Approve</a>
        <a href="${escapeHtml(rejectUrl)}" style="display:inline-block;margin:0 0 8px;padding:13px 18px;border-radius:6px;background:#b42332;color:#ffffff;font-weight:700;text-decoration:none">&#10007; Reject</a>
      </p>
    </main>`;
    try {
      await this.#transport.sendMail({
        from: this.from,
        to: this.to,
        subject: `[${environment}] T212 stop approval: ${headline}`,
        text,
        html,
      });
    } catch (cause) {
      throw new NotificationDeliveryError(
        `Could not deliver the approval email for card ${card.id}.`,
        card.id,
        { cause },
      );
    }
  }

  async sendAlert(
    environment: TradingEnvironment,
    subject: string,
    message: string,
  ): Promise<void> {
    const label = environment.toUpperCase();
    try {
      await this.#transport.sendMail({
        from: this.from,
        to: this.to,
        subject: `[${label}] T212 safety alert: ${subject}`,
        text: `${label} safety alert\n\n${message}`,
        html: `<main style="font-family:Arial,sans-serif"><h1>[${escapeHtml(label)}] Safety alert</h1><h2>${escapeHtml(subject)}</h2><p>${escapeHtml(message).replace(/\n/g, "<br>")}</p></main>`,
      });
    } catch (cause) {
      throw new NotificationDeliveryError(
        "Could not deliver a T212 safety alert.",
        null,
        { cause },
      );
    }
  }

  async sendMoverReport(
    environment: TradingEnvironment,
    message: string,
  ): Promise<void> {
    try {
      await this.#transport.sendMail({
        from: this.from,
        to: this.to,
        subject: `[${environment.toUpperCase()}] T212 pre-market movers`,
        text: message,
        html: `<main style="font-family:Arial,sans-serif"><h1>Pre-market movers</h1><p>${escapeHtml(message).replace(/\n/g, "<br>")}</p></main>`,
      });
    } catch (cause) {
      throw new NotificationDeliveryError(
        "Could not deliver the pre-market movers email.",
        null,
        { cause },
      );
    }
  }
}

export class TelegramNotifier implements Notifier {
  async send(): Promise<void> {
    throw new NotificationConfigurationError(
      "Telegram notifications are not enabled. Remove 'telegram' from notify.channels until Telegram is configured.",
    );
  }

  async sendAlert(): Promise<void> {
    throw new NotificationConfigurationError(
      "Telegram notifications are not enabled. Remove 'telegram' from notify.channels until Telegram is configured.",
    );
  }
}

export class MultiChannelNotifier implements Notifier {
  constructor(readonly notifiers: readonly Notifier[]) {}

  async send(
    card: TradeCardRow,
    approveUrl: string,
    rejectUrl: string,
  ): Promise<void> {
    for (const notifier of this.notifiers) {
      await notifier.send(card, approveUrl, rejectUrl);
    }
  }

  async sendAlert(
    environment: TradingEnvironment,
    subject: string,
    message: string,
  ): Promise<void> {
    const outcomes = await Promise.allSettled(
      this.notifiers.map((notifier) =>
        notifier.sendAlert(environment, subject, message),
      ),
    );
    const failures = outcomes
      .filter(
        (outcome): outcome is PromiseRejectedResult =>
          outcome.status === "rejected",
      )
      .map((outcome) => outcome.reason);
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        "One or more safety-alert channels failed.",
      );
    }
  }
}

function stopChangeMarket(
  value: unknown,
): Record<"fill_price" | "trade_price" | "bid" | "ask", number | null> {
  const data =
    typeof value === "object" && value !== null
      ? (value as Record<string, unknown>)
      : {};
  const read = (key: string): number | null =>
    typeof data[key] === "number" ? data[key] : null;
  return {
    fill_price: read("fill_price"),
    trade_price: read("trade_price"),
    bid: read("bid"),
    ask: read("ask"),
  };
}

export function createNotifier(
  config: BotConfig,
  environment: NodeJS.ProcessEnv = process.env,
): Notifier {
  if (config.notify.channels.includes("telegram")) {
    throw new NotificationConfigurationError(
      "Telegram notifications are not enabled. Remove 'telegram' from notify.channels until Telegram is configured.",
    );
  }
  const notifiers = config.notify.channels.map((channel) => {
    if (channel === "email") {
      return EmailNotifier.fromEnvironment(environment);
    }
    if (channel === "telegram") {
      return new TelegramNotifier();
    }
    const neverChannel: never = channel;
    throw new NotificationConfigurationError(
      `Unsupported notification channel: ${neverChannel}`,
    );
  });
  return new MultiChannelNotifier(notifiers);
}

function requiredEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
): string {
  const value = environment[name];
  if (value === undefined || value.trim() === "") {
    throw new NotificationConfigurationError(
      `Set ${name} to configure the email notifier.`,
    );
  }
  return value.trim();
}

function formatMoney(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatEstimatedPnl(value: number | null | undefined): string {
  if (value === null || value === undefined) {
    return "Unavailable";
  }
  const sign = value > 0 ? "+" : value < 0 ? "-" : "";
  return `${sign}£${Math.abs(value).toFixed(2)} (estimate; fill, FX and charges may differ)`;
}

function formatEmailDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) {
    return value;
  }
  const parts = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone: "Europe/London",
    year: "numeric",
  }).formatToParts(timestamp);
  const values = Object.fromEntries(
    parts.map(({ type, value: part }) => [type, part]),
  );
  return `${values.day}-${values.month}-${values.year} ${values.hour}:${values.minute}:${values.second}`;
}

function formatMaybeMoney(value: number | null): string {
  return value === null ? "Not set" : formatMoney(value);
}

function formatMaybeOdds(value: number | null): string {
  return value === null ? "Not available" : `${value.toFixed(2)}%`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character] ?? character;
  });
}

function extractHeadlines(value: Json): { title: string; source: string }[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const headlines: { title: string; source: string }[] = [];
  for (const item of value) {
    if (
      typeof item === "object" &&
      item !== null &&
      !Array.isArray(item) &&
      typeof item.title === "string"
    ) {
      headlines.push({
        title: item.title,
        source:
          typeof item.source === "string" ? item.source : "Unknown source",
      });
    }
  }
  return headlines;
}
