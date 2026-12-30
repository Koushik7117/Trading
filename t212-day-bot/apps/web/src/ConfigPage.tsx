import { createContext, useContext, useEffect, useId, useState } from "react";
import type { ReactNode } from "react";
import type { BotConfig } from "@t212/core/browser";
import {
  ControlError,
  getConfig,
  putConfig,
  type ConfigSnapshot,
  type WorkerControl,
  type WorkerStatus,
} from "./control.js";

export interface RuntimeFlags {
  killSwitch: boolean;
  /** Null when the database does not yet allow the owner to read the flag. */
  safetyChecks: boolean | null;
}

interface FormState {
  draft: BotConfig;
  issues: ControlError["issues"];
  set: (path: string, value: unknown) => void;
}

const FormContext = createContext<FormState | null>(null);

const fieldHelp: Record<string, string> = {
  "scan.intervalMinutes":
    "Time between scan cycles, from 1 to 1,440 minutes. For example, 15 scans roughly every 15 minutes within the trading window.",
  "scan.tradingWindow.start":
    "Earliest scan time in New York time, using a 24-hour clock. For example, 09:45 is 9:45 a.m. Eastern.",
  "scan.tradingWindow.end":
    "End of the scan window in New York time; it must be later than the start. For example, 15:30 is 3:30 p.m. Eastern.",
  "scan.setups":
    "Enter exact scanner setup names separated by commas. Example: orb, breakout_20d. Use orb for a breakout of the first 15-minute opening range during the session; breakout_20d looks for a daily close above the previous 20 closes. Other daily tags include bull_flag and oversold. Daily hits need a scanner-provided entry level or they are skipped. Neither breakout nor daily is a recognized setup name.",
  "risk.dailyLossLimitGbp":
    "Daily hard-loss threshold in pounds, including committed stop risk. For example, 50 sets a £50 threshold. Safety checks must be enabled for the trading safety gates.",
  "risk.softLimitPct":
    "Percentage of the daily loss limit at which the soft threshold is reached. For example, 70 with a £50 limit gives £35. Safety checks must be enabled for the trading safety gates.",
  "risk.maxLossPerTradeGbp":
    "Maximum planned loss per trade in pounds, used in sizing against the stop. For example, 15 targets no more than £15 of planned stop risk; actual losses can differ.",
  "risk.maxTradesPerDay":
    "Maximum daily entry trades. For example, 3 limits the day to three entries when safety checks are enabled.",
  "risk.maxPositionGbp":
    "Maximum planned position value in pounds. For example, 500 caps the planned position at £500.",
  "risk.maxSharesPerTrade":
    "Maximum whole shares per trade. For example, 2 limits a candidate to two shares, even if other limits permit more.",
  "risk.minRewardRisk":
    "Minimum planned reward-to-risk ratio. For example, 2 requires planned reward of at least twice the planned risk; it does not guarantee returns.",
  "dynamicStop.stepPercent":
    "With 2: at 4% above the fill price the stop moves to 2% above it, at 6% to 4%, and so on. Applies to all orders. Restart the worker after saving.",
  "dynamicStop.marketDataMaxAgeSeconds":
    "Maximum age of Alpaca IEX quotes and trades for stop changes, from 1 to 900 seconds. Older data can result in unsafe stop changes. Lower values can prevent proposals or stop restoration after cancellation, leaving a position unprotected. Restart the worker after saving.",
  "card.expiryMinutes":
    "How long a new approval card remains valid, from 1 to 1,440 minutes. For example, 5 gives five minutes to act.",
  "card.maxPriceDriftPct":
    "Maximum allowed percentage change from the card's reference price before execution. For example, 2 allows up to 2% drift; pre-order safety checks must be enabled.",
  "order.entryType":
    "Limit submits an entry with a specified price; market requests the available market price. A limit may not fill, while a market order can fill at an unexpected price.",
  "order.flatByNy":
    "New York time at which the risk monitor can propose a flat-by-close exit card, for example 15:55. The exit still requires explicit approval; this does not automatically close the position.",
  "order.executionTimeoutSeconds":
    "How long the worker waits for an unfilled entry before attempting cancellation, from 5 to 900 seconds. For example, 120 is two minutes.",
  "watchlist.source":
    "This setting is stored as supabase or file, but the live worker currently reads the enabled Supabase watchlist regardless of this selection.",
  retention:
    "Age in whole days before eligible records can be deleted, from 1 to 365. For example, 1 means older than one day. The worker checks on startup and hourly; deletion is permanent.",
};

const toggleHelp: Record<string, string> = {
  "Safety checks":
    "Applies immediately. Enables the kill switch, halted-day, loss and trade-limit gates, and pre-order checks. With this off, those gates are not enforced.",
  "Kill switch":
    "Applies immediately. When safety checks are enabled, turning this on blocks scanning and new execution. It does not automatically close existing positions.",
  "Email notifications":
    "Send approval cards and safety alerts by email. Email delivery requires the worker's SMTP configuration.",
  "Market movers":
    "Discover Massive gainers separately from the watchlist. Requires MASSIVE_API_KEY and real-time snapshot access. Pre-market reports are sent by email; restart the worker after changing this setting.",
  "Telegram notifications":
    "Telegram delivery is not implemented. It cannot be enabled for a runnable configuration.",
  "Kill switch default":
    "Stored in the configuration, but the worker currently uses the database runtime flag instead. Use the Kill switch toggle above to change the active flag.",
  "Audit log":
    "Permanently delete audit events in the worker's environment after the configured retention period. For example, enable this and set 1 day to remove older events.",
  Approvals:
    "Delete old approvals only for rejected, expired, closed or failed cards. Deleting an eligible expired trade card also deletes its approvals, even if this switch is off.",
  "Execution intents":
    "Delete old submitted or rejected intents belonging to finished cards. Submitting and unknown intents are retained for reconciliation.",
  "Expired trade cards":
    "Delete old expired cards only when they have no orders or execution intents. Their approvals are also deleted; audit references are preserved without the card link.",
};

export function Help({ label, text }: { label: string; text: string }) {
  const id = useId();
  return (
    <span className="config-help">
      <button
        aria-describedby={id}
        aria-label={`Help: ${label}`}
        className="config-help-trigger"
        type="button"
      >
        ?
      </button>
      <span className="config-help-tip" id={id} role="tooltip">
        {text}
      </span>
    </span>
  );
}

export default function ConfigPage({
  worker,
  flags,
  environment,
  onSetKillSwitch,
  onSetSafetyChecks,
  onConfigLoaded,
}: {
  worker: WorkerControl;
  flags: RuntimeFlags;
  environment: "demo" | "live";
  onSetKillSwitch: (enabled: boolean) => Promise<void>;
  onSetSafetyChecks: (enabled: boolean) => Promise<void>;
  onConfigLoaded: (config: BotConfig) => void;
}) {
  const [saved, setSaved] = useState<ConfigSnapshot | null>(null);
  const [draft, setDraft] = useState<BotConfig | null>(null);
  const [issues, setIssues] = useState<ControlError["issues"]>([]);
  const [message, setMessage] = useState<{
    kind: "success" | "error";
    text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const reachable = worker.status !== null;
  const dirty =
    saved !== null &&
    draft !== null &&
    JSON.stringify(saved.config) !== JSON.stringify(draft);

  const load = async (): Promise<void> => {
    try {
      const snapshot = await getConfig();
      setSaved(snapshot);
      setDraft(snapshot.config);
      setIssues([]);
      setMessage(null);
      onConfigLoaded(snapshot.config);
    } catch (cause) {
      setMessage({ kind: "error", text: (cause as Error).message });
    }
  };

  useEffect(() => {
    if (reachable && !dirty) {
      void load();
    }
    // Reload only when the control service becomes reachable.
  }, [reachable]);

  const set = (path: string, value: unknown): void => {
    setMessage(null);
    setIssues((current) => current.filter((issue) => issue.path !== path));
    setDraft((current) => {
      if (current === null) {
        return current;
      }
      const next = structuredClone(current);
      const keys = path.split(".");
      const last = keys.pop()!;
      let target = next as unknown as Record<string, unknown>;
      for (const key of keys) {
        target = target[key] as Record<string, unknown>;
      }
      target[last] = value;
      return next;
    });
  };

  const save = async (restart: boolean): Promise<void> => {
    if (saved === null || draft === null) {
      return;
    }
    setSaving(true);
    setIssues([]);
    try {
      const snapshot = await putConfig({
        config: draft,
        revision: saved.revision,
      });
      setSaved(snapshot);
      setDraft(snapshot.config);
      onConfigLoaded(snapshot.config);
      setMessage({
        kind: "success",
        text: restart
          ? "Configuration saved. Worker restart requested."
          : "Configuration saved. It applies the next time the worker starts.",
      });
      if (restart) {
        await worker.run("restart");
      }
    } catch (cause) {
      setIssues(cause instanceof ControlError ? cause.issues : []);
      setMessage({ kind: "error", text: (cause as Error).message });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="page-content">
      <p className="eyebrow">CONTROL CENTRE</p>
      <h2>Configuration</h2>
      <p className="intro">
        Runtime flags apply immediately. Settings are saved to{" "}
        <code>config/bot.config.json</code> and apply when the worker restarts.
      </p>
      <p className="muted">Hover over a control or focus its ? for help.</p>

      <WorkerPanel environment={environment} worker={worker} />

      <section className="panel">
        <h3>Runtime flags</h3>
        <Toggle
          checked={flags.safetyChecks ?? false}
          description={
            flags.safetyChecks === null
              ? "Unavailable. Apply the 20261222090000 migration in the Supabase SQL Editor."
              : "Enforces the kill switch, halted day, loss limits, trade limit and pre-order checks."
          }
          disabled={flags.safetyChecks === null}
          label="Safety checks"
          onChange={(enabled) => void onSetSafetyChecks(enabled)}
        />
        <Toggle
          checked={flags.killSwitch}
          danger
          description="Stops scanning, notifications and new execution."
          label="Kill switch"
          onChange={(enabled) => void onSetKillSwitch(enabled)}
        />
        {flags.safetyChecks === false ? (
          <p className="callout warning" role="alert">
            Safety checks are off. The kill switch and risk limits are not
            enforced.
          </p>
        ) : null}
      </section>

      {draft === null ? (
        <section className="panel">
          <p role="status">
            {message?.text ??
              (reachable
                ? "Loading configuration…"
                : "Settings are available once the control service is running.")}
          </p>
          {reachable && message ? (
            <button
              className="secondary-button"
              onClick={() => void load()}
              type="button"
            >
              Retry
            </button>
          ) : null}
        </section>
      ) : (
        <FormContext.Provider value={{ draft, issues, set }}>
          <form
            className="config-form"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              void save(false);
            }}
          >
            <div className="config-grid">
              <Section title="Scan schedule" hint="New York time">
                <NumberField
                  label="Scan every (minutes)"
                  path="scan.intervalMinutes"
                />
                <TimeField
                  label="Window start"
                  path="scan.tradingWindow.start"
                />
                <TimeField label="Window end" path="scan.tradingWindow.end" />
                <ListField label="Setups" path="scan.setups" />
                <FieldToggle
                  label="Market movers"
                  path="marketMovers.enabled"
                  description="Discover top gainers without changing the watchlist."
                />
                <FieldToggle
                  label="Dynamic stop-loss"
                  path="dynamicStop.enabled"
                  description="Demo only. Email an approval card to raise the stop as price rises."
                />
                <NumberField
                  label="Percentage-point step"
                  path="dynamicStop.stepPercent"
                />
                <NumberField
                  label="Alpaca data max age (seconds)"
                  path="dynamicStop.marketDataMaxAgeSeconds"
                />
              </Section>
              <Section title="Risk limits">
                <NumberField
                  label="Daily loss limit (£)"
                  path="risk.dailyLossLimitGbp"
                />
                <NumberField label="Soft limit (%)" path="risk.softLimitPct" />
                <NumberField
                  label="Max loss per trade (£)"
                  path="risk.maxLossPerTradeGbp"
                />
                <NumberField
                  label="Max trades per day"
                  path="risk.maxTradesPerDay"
                />
                <NumberField
                  label="Max position (£)"
                  path="risk.maxPositionGbp"
                />
                <NumberField
                  label="Max shares per trade"
                  path="risk.maxSharesPerTrade"
                />
                <NumberField
                  label="Min reward / risk"
                  path="risk.minRewardRisk"
                />
              </Section>
              <Section title="Trade cards and orders">
                <NumberField
                  label="Card expiry (minutes)"
                  path="card.expiryMinutes"
                />
                <NumberField
                  label="Max price drift (%)"
                  path="card.maxPriceDriftPct"
                />
                <SelectField
                  label="Entry type"
                  options={["limit", "market"]}
                  path="order.entryType"
                />
                <TimeField label="Flat by" path="order.flatByNy" />
                <NumberField
                  label="Execution timeout (seconds)"
                  path="order.executionTimeoutSeconds"
                />
              </Section>
              <Section title="Sources and notifications">
                <SelectField
                  label="Watchlist source"
                  options={["supabase", "file"]}
                  path="watchlist.source"
                />
                <ChannelToggles />
                <FieldToggle
                  description="Initial state only. Use the runtime flag above to stop the bot now."
                  label="Kill switch default"
                  path="killSwitch.default"
                />
              </Section>
            </div>

            <Section
              title="Data retention"
              hint="Purged at worker start, then hourly"
            >
              <PurgeRow
                description="Audit events older than the retention period."
                label="Audit log"
                path="purge.auditLog"
              />
              <PurgeRow
                description="Approval records of rejected, expired, closed or failed cards."
                label="Approvals"
                path="purge.approvals"
              />
              <PurgeRow
                description="Settled intents of finished cards. Unreconciled intents are always kept."
                label="Execution intents"
                path="purge.executionIntents"
              />
              <PurgeRow
                description="Expired cards with no orders or intents, together with their approvals."
                label="Expired trade cards"
                path="purge.expiredTradeCards"
              />
              <p className="muted">Purged records cannot be recovered.</p>
            </Section>

            <div className="save-bar">
              <span
                aria-live="polite"
                className={message ? `save-message ${message.kind}` : "muted"}
              >
                {message?.text ??
                  (dirty ? "You have unsaved changes." : "All changes saved.")}
              </span>
              <button
                className="secondary-button"
                disabled={saving}
                onClick={() => void load()}
                title="Reload the saved configuration, discarding any unsaved edits."
                type="button"
              >
                {dirty ? "Discard" : "Reload"}
              </button>
              <button
                disabled={!dirty || saving || !reachable}
                title="Save changes to the config file. The worker uses them on its next start."
                type="submit"
              >
                {saving ? "Saving…" : "Save"}
              </button>
              <button
                className="approve-button"
                disabled={!dirty || saving || worker.status?.managed !== true}
                onClick={() => void save(true)}
                title="Save the settings and request a worker restart. In-flight work finishes first."
                type="button"
              >
                Save and restart bot
              </button>
            </div>
          </form>
        </FormContext.Provider>
      )}
    </section>
  );
}

export function WorkerBadge({ status }: { status: WorkerStatus | null }) {
  const state = status?.state ?? "unknown";
  return (
    <span className={`worker-badge ${state}`} role="status">
      <span aria-hidden="true" className="worker-dot" />
      Worker {state}
    </span>
  );
}

function WorkerPanel({
  worker,
  environment,
}: {
  worker: WorkerControl;
  environment: "demo" | "live";
}) {
  const { status, error, pending, run } = worker;
  const state = status?.state;
  const controllable = status !== null && status.managed && !pending;

  const confirmAndRun = (action: "stop" | "restart"): void => {
    const verb = action === "stop" ? "Stop" : "Restart";
    if (
      window.confirm(
        `${verb} the worker bot? Work already in progress finishes first.`,
      )
    ) {
      void run(action);
    }
  };

  return (
    <section className="panel worker-panel">
      <div className="section-heading">
        <div>
          <h3>Worker bot</h3>
          <p className="muted">
            {status === null
              ? "Status unknown"
              : status.startedAt
                ? `${status.environment.toUpperCase()} · PID ${status.pid} · started ${new Date(status.startedAt).toLocaleTimeString()}`
                : `${status.environment.toUpperCase()} environment`}
          </p>
        </div>
        <WorkerBadge status={status} />
      </div>
      <div className="worker-actions">
        <button
          className="approve-button"
          disabled={!controllable || state !== "stopped"}
          onClick={() => void run("start")}
          title="Start the managed worker using the saved configuration."
          type="button"
        >
          Start
        </button>
        <button
          disabled={!controllable || state !== "running"}
          onClick={() => confirmAndRun("restart")}
          title="Restart the worker after in-flight work finishes, using the saved configuration."
          type="button"
        >
          Restart
        </button>
        <button
          className="reject-button"
          disabled={
            !controllable || (state !== "running" && state !== "starting")
          }
          onClick={() => confirmAndRun("stop")}
          title="Stop the worker after in-flight work finishes."
          type="button"
        >
          Stop
        </button>
      </div>
      {error ? (
        <p className="callout warning" role="alert">
          {error}
        </p>
      ) : null}
      {status?.lastError ? (
        <p className="callout warning" role="alert">
          {status.lastError}
        </p>
      ) : null}
      {status && !status.managed ? (
        <p className="callout">
          A worker started outside the dashboard is running. Stop it in its
          terminal to control it from here.
        </p>
      ) : null}
      {status && status.environment !== environment ? (
        <p className="callout warning" role="alert">
          The worker uses {status.environment.toUpperCase()} but this dashboard
          shows {environment.toUpperCase()}.
        </p>
      ) : null}
      {status?.configStale ? (
        <p className="callout">
          Restart the worker to apply the latest saved configuration.
        </p>
      ) : null}
      {status && status.logs.length > 0 ? (
        <details>
          <summary>Recent worker log ({status.logs.length} lines)</summary>
          <pre className="worker-log">
            {status.logs.map(formatLogLine).join("\n")}
          </pre>
        </details>
      ) : null}
    </section>
  );
}

export function formatLogLine(line: string): string {
  try {
    const entry = JSON.parse(line) as {
      time: number;
      level: number;
      msg: string;
      error?: string;
      reason?: string;
      err?: { message?: string };
      ticker?: string;
      setup?: string;
      stage?: string;
    };
    const level =
      entry.level >= 50 ? "ERROR" : entry.level >= 40 ? "WARN" : "INFO";
    const detail = entry.error ?? entry.reason ?? entry.err?.message;
    const context = [
      entry.ticker && `ticker=${entry.ticker}`,
      entry.setup && `setup=${entry.setup}`,
      entry.stage && `stage=${entry.stage}`,
    ].filter(Boolean);
    return `${new Date(entry.time).toLocaleTimeString()} ${level} ${entry.msg}${context.length ? ` [${context.join(", ")}]` : ""}${detail ? `: ${detail}` : ""}`;
  } catch {
    return line;
  }
}

function Section({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <section className="panel">
      <div className="section-heading config-section-heading">
        <h3>{title}</h3>
        {hint ? <span className="muted">{hint}</span> : null}
      </div>
      {children}
    </section>
  );
}

function useField(path: string) {
  const form = useContext(FormContext)!;
  const value = path
    .split(".")
    .reduce<unknown>(
      (current, key) => (current as Record<string, unknown>)[key],
      form.draft,
    );
  return {
    value,
    error: form.issues.find(
      (issue) => issue.path === path || issue.path.startsWith(`${path}.`),
    )?.message,
    set: (next: unknown) => form.set(path, next),
  };
}

function Field({
  label,
  error,
  help,
  children,
}: {
  label: string;
  error: string | undefined;
  help: string;
  children: (id: string) => ReactNode;
}) {
  const id = useId();
  return (
    <div className={error ? "field invalid" : "field"}>
      <span className="config-field-label">
        <label htmlFor={id}>{label}</label>
        <Help label={label} text={help} />
      </span>
      {children(id)}
      {error ? <small className="error-text">{error}</small> : null}
    </div>
  );
}

function NumberField({ label, path }: { label: string; path: string }) {
  const { value, error, set } = useField(path);
  return (
    <Field error={error} help={fieldHelp[path] ?? ""} label={label}>
      {(id) => (
        <input
          id={id}
          inputMode="decimal"
          onChange={(event) =>
            set(event.target.value === "" ? "" : Number(event.target.value))
          }
          step="any"
          type="number"
          value={value as number | string}
        />
      )}
    </Field>
  );
}

function TimeField({ label, path }: { label: string; path: string }) {
  const { value, error, set } = useField(path);
  return (
    <Field error={error} help={fieldHelp[path] ?? ""} label={label}>
      {(id) => (
        <input
          id={id}
          onChange={(event) => set(event.target.value)}
          type="time"
          value={value as string}
        />
      )}
    </Field>
  );
}

function SelectField({
  label,
  path,
  options,
}: {
  label: string;
  path: string;
  options: string[];
}) {
  const { value, error, set } = useField(path);
  return (
    <Field error={error} help={fieldHelp[path] ?? ""} label={label}>
      {(id) => (
        <select
          id={id}
          onChange={(event) => set(event.target.value)}
          value={value as string}
        >
          {options.map((option) => (
            <option key={option} value={option}>
              {option}
            </option>
          ))}
        </select>
      )}
    </Field>
  );
}

function ListField({ label, path }: { label: string; path: string }) {
  const { value, error, set } = useField(path);
  const parse = (text: string): string[] =>
    text
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  const joined = (value as string[]).join(", ");
  const [text, setText] = useState(joined);
  useEffect(() => {
    setText((current) =>
      parse(current).join(", ") === joined ? current : joined,
    );
  }, [joined]);
  return (
    <Field
      error={error}
      help={fieldHelp[path] ?? ""}
      label={`${label} (comma separated)`}
    >
      {(id) => (
        <input
          id={id}
          onChange={(event) => {
            setText(event.target.value);
            set(parse(event.target.value));
          }}
          value={text}
        />
      )}
    </Field>
  );
}

function ChannelToggles() {
  const { value, error, set } = useField("notify.channels");
  const channels = value as BotConfig["notify"]["channels"];
  return (
    <>
      <Toggle
        checked={channels.includes("email")}
        description="Approval cards and safety alerts."
        label="Email notifications"
        onChange={(enabled) =>
          set(
            enabled
              ? [...channels, "email"]
              : channels.filter((channel) => channel !== "email"),
          )
        }
      />
      <Toggle
        checked={channels.includes("telegram")}
        description="Not available yet."
        disabled={!channels.includes("telegram")}
        label="Telegram notifications"
        onChange={() =>
          set(channels.filter((channel) => channel !== "telegram"))
        }
      />
      {error ? <small className="error-text">{error}</small> : null}
    </>
  );
}

function FieldToggle({
  label,
  description,
  path,
}: {
  label: string;
  description: string;
  path: string;
}) {
  const { value, set } = useField(path);
  return (
    <Toggle
      checked={value as boolean}
      description={description}
      label={label}
      onChange={set}
    />
  );
}

function PurgeRow({
  label,
  description,
  path,
}: {
  label: string;
  description: string;
  path: string;
}) {
  const enabled = useField(`${path}.enabled`);
  const days = useField(`${path}.retentionDays`);
  return (
    <div className="purge-row">
      <FieldToggle
        description={description}
        label={label}
        path={`${path}.enabled`}
      />
      <Field
        error={days.error ?? enabled.error}
        help={fieldHelp.retention ?? ""}
        label="Keep for (days)"
      >
        {(id) => (
          <input
            id={id}
            aria-label={`${label} retention in days`}
            min={1}
            onChange={(event) =>
              days.set(
                event.target.value === "" ? "" : Number(event.target.value),
              )
            }
            type="number"
            value={days.value as number | string}
          />
        )}
      </Field>
    </div>
  );
}

function Toggle({
  label,
  description,
  checked,
  onChange,
  disabled = false,
  danger = false,
}: {
  label: string;
  description: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  danger?: boolean;
}) {
  const id = useId();
  return (
    <div className="toggle-row">
      <span>
        <span className="config-field-label">
          <strong id={id}>{label}</strong>
          <Help label={label} text={toggleHelp[label] ?? description} />
        </span>
        <small>{description}</small>
      </span>
      <button
        aria-checked={checked}
        aria-labelledby={id}
        className={danger ? "toggle danger" : "toggle"}
        disabled={disabled}
        onClick={() => onChange(!checked)}
        role="switch"
        type="button"
      >
        <span />
      </button>
    </div>
  );
}
