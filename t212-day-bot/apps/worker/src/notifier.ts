import nodemailer, { type SendMailOptions } from "nodemailer";
import type { BotConfig, TradeCardRow, TradingEnvironment } from "@t212/core";
import type { Json } from "@t212/core";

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
      environment.SMTP_TLS_REJECT_UNAUTHORIZED?.trim().toLowerCase() !== "false";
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
    const environment = card.environment.toUpperCase();
    const subject = `[${environment}] T212 trade approval: ${card.ticker} ${card.setup_name}`;
    const headlineText = extractHeadlines(card.headlines)
      .map((headline) => `- ${headline.title} (${headline.source})`)
      .join("\n");
    const text = [
      `${environment} trade approval requested`,
      `${card.side.toUpperCase()} ${card.quantity} ${card.ticker}`,
      `Reference price: ${formatMoney(card.reference_price)}`,
      `Entry: ${card.entry_type}${card.limit_price === null ? "" : ` at ${formatMoney(card.limit_price)}`}`,
      `Stop: ${formatMaybeMoney(card.stop_price)}`,
      `Target: ${formatMaybeMoney(card.target_price)}`,
      `Maximum loss: £${card.max_loss_gbp.toFixed(2)}`,
      `Time Machine target odds: ${formatMaybeOdds(card.time_machine_odds)}`,
      `Setup: ${card.setup_name}`,
      `Expires: ${card.expires_at ?? "unknown"}`,
      "",
      "Review and decide on the authenticated approval page:",
      `Approve page: ${approveUrl}`,
      `Reject page: ${rejectUrl}`,
      "",
      headlineText ? `Top headlines:\n${headlineText}\n` : "",
      "This software reads delayed public data and does arithmetic; it is not financial advice. Most day traders lose money.",
    ]
      .filter(Boolean)
      .join("\n");

    const headlines = extractHeadlines(card.headlines);
    const headlinesHtml = headlines.length
      ? `<ul>${headlines.map((headline) => `<li>${escapeHtml(headline.title)} (${escapeHtml(headline.source)})</li>`).join("")}</ul>`
      : "<p>No headlines were returned.</p>";
    const html = `<main style="font-family:Arial,sans-serif;max-width:640px;margin:auto;color:#18232d">
      <h1>[${escapeHtml(environment)}] Trade approval requested</h1>
      <p><strong>${escapeHtml(card.side.toUpperCase())} ${escapeHtml(String(card.quantity))} ${escapeHtml(card.ticker)}</strong></p>
      <dl>
        <dt>Reference price</dt><dd>${escapeHtml(formatMoney(card.reference_price))}</dd>
        <dt>Entry</dt><dd>${escapeHtml(card.entry_type)}${card.limit_price === null ? "" : ` at ${escapeHtml(formatMoney(card.limit_price))}`}</dd>
        <dt>Stop</dt><dd>${escapeHtml(formatMaybeMoney(card.stop_price))}</dd>
        <dt>Target</dt><dd>${escapeHtml(formatMaybeMoney(card.target_price))}</dd>
        <dt>Maximum loss</dt><dd>£${card.max_loss_gbp.toFixed(2)}</dd>
        <dt>Time Machine target odds</dt><dd>${escapeHtml(formatMaybeOdds(card.time_machine_odds))}</dd>
        <dt>Setup</dt><dd>${escapeHtml(card.setup_name)}</dd>
        <dt>Expires</dt><dd>${escapeHtml(card.expires_at ?? "unknown")}</dd>
      </dl>
      <h2>Top headlines</h2>${headlinesHtml}
      <p><a href="${escapeHtml(approveUrl)}">Review approval</a></p>
      <p><a href="${escapeHtml(rejectUrl)}">Review rejection</a></p>
      <p>This software reads delayed public data and does arithmetic; it is not financial advice. Most day traders lose money.</p>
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

function extractHeadlines(
  value: Json,
): { title: string; source: string }[] {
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
        source: typeof item.source === "string" ? item.source : "Unknown source",
      });
    }
  }
  return headlines;
}
