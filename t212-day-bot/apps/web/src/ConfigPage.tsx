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
                type="button"
              >
                {dirty ? "Discard" : "Reload"}
              </button>
              <button disabled={!dirty || saving || !reachable} type="submit">
                {saving ? "Saving…" : "Save"}
              </button>
              <button
                className="approve-button"
                disabled={!dirty || saving || worker.status?.managed !== true}
                onClick={() => void save(true)}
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
          type="button"
        >
          Start
        </button>
        <button
          disabled={!controllable || state !== "running"}
          onClick={() => confirmAndRun("restart")}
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

function formatLogLine(line: string): string {
  try {
    const entry = JSON.parse(line) as {
      time: number;
      level: number;
      msg: string;
      error?: string;
      reason?: string;
    };
    const level =
      entry.level >= 50 ? "ERROR" : entry.level >= 40 ? "WARN" : "INFO";
    const detail = entry.error ?? entry.reason;
    return `${new Date(entry.time).toLocaleTimeString()} ${level} ${entry.msg}${detail ? `: ${detail}` : ""}`;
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
  children,
}: {
  label: string;
  error: string | undefined;
  children: ReactNode;
}) {
  return (
    <label className={error ? "field invalid" : "field"}>
      <span>{label}</span>
      {children}
      {error ? <small className="error-text">{error}</small> : null}
    </label>
  );
}

function NumberField({ label, path }: { label: string; path: string }) {
  const { value, error, set } = useField(path);
  return (
    <Field error={error} label={label}>
      <input
        inputMode="decimal"
        onChange={(event) =>
          set(event.target.value === "" ? "" : Number(event.target.value))
        }
        step="any"
        type="number"
        value={value as number | string}
      />
    </Field>
  );
}

function TimeField({ label, path }: { label: string; path: string }) {
  const { value, error, set } = useField(path);
  return (
    <Field error={error} label={label}>
      <input
        onChange={(event) => set(event.target.value)}
        type="time"
        value={value as string}
      />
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
    <Field error={error} label={label}>
      <select
        onChange={(event) => set(event.target.value)}
        value={value as string}
      >
        {options.map((option) => (
          <option key={option} value={option}>
            {option}
          </option>
        ))}
      </select>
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
    <Field error={error} label={`${label} (comma separated)`}>
      <input
        onChange={(event) => {
          setText(event.target.value);
          set(parse(event.target.value));
        }}
        value={text}
      />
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
      <Field error={days.error ?? enabled.error} label="Keep for (days)">
        <input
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
        <strong id={id}>{label}</strong>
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
