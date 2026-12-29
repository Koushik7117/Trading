import { useEffect, useState } from "react";
import { formatInstrumentLabel, type TradeCardRow } from "@t212/core/browser";
import { readMoverData } from "@t212/core/browser";
import Dashboard from "./Dashboard.js";
import { browserApi } from "./supabase.js";

type PageState =
  | { kind: "loading" }
  | { kind: "configuration-error"; message: string }
  | { kind: "signed-out"; message: string | null }
  | { kind: "wrong-owner" }
  | { kind: "loading-card" }
  | { kind: "ready"; card: TradeCardRow }
  | { kind: "decided"; card: TradeCardRow }
  | { kind: "expired"; message: string }
  | { kind: "error"; message: string };

const cardId = new URLSearchParams(window.location.search).get("cardId");
const token = new URLSearchParams(window.location.search).get("token");
const requestedAction = new URLSearchParams(window.location.search).get(
  "action",
);
const environment = import.meta.env.VITE_T212_ENV === "live" ? "live" : "demo";
const ownerEmail = import.meta.env.VITE_OWNER_EMAIL ?? "";

export default function App() {
  const search = new URLSearchParams(window.location.search);
  if (search.has("cardId") || search.has("token") || search.has("action")) {
    return <ApprovalApp />;
  }
  return <Dashboard />;
}

function ApprovalApp() {
  const supabaseUrl = import.meta.env.VITE_SUPABASE_URL ?? "";
  const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? "";
  const api = browserApi;
  const [page, setPage] = useState<PageState>({ kind: "loading" });
  const [email, setEmail] = useState(ownerEmail);
  const [submitting, setSubmitting] = useState(false);
  const [secondsRemaining, setSecondsRemaining] = useState<number | null>(null);

  useEffect(() => {
    if (!supabaseUrl || !supabaseAnonKey || !ownerEmail) {
      setPage({
        kind: "configuration-error",
        message:
          "Approval page configuration is missing. Set VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, and VITE_OWNER_EMAIL.",
      });
      return;
    }
    if (!cardId || !token) {
      setPage({
        kind: "error",
        message: "This approval link is missing its card or token.",
      });
      return;
    }
    if (api === null) {
      return;
    }

    let active = true;
    const loadCard = async (): Promise<void> => {
      setPage({ kind: "loading-card" });
      const { data, error } = await api.auth.getSession();
      if (!active) {
        return;
      }
      if (error) {
        setPage({ kind: "error", message: error.message });
        return;
      }
      const session = data.session;
      if (!session) {
        setPage({ kind: "signed-out", message: null });
        return;
      }
      if (session.user.email?.toLowerCase() !== ownerEmail.toLowerCase()) {
        setPage({ kind: "wrong-owner" });
        return;
      }

      try {
        const cards = await api.getCardForApproval(cardId, token);
        if (!active) {
          return;
        }
        const card = cards[0];
        if (!card) {
          setPage({
            kind: "expired",
            message: "This approval is no longer available.",
          });
          return;
        }
        if (card.environment !== environment) {
          setPage({
            kind: "error",
            message: `This card belongs to ${card.environment.toUpperCase()}, but this page is configured for ${environment.toUpperCase()}.`,
          });
          return;
        }
        if (
          card.expires_at === null ||
          Date.parse(card.expires_at) <= Date.now()
        ) {
          setPage({
            kind: "expired",
            message: "This approval link has expired.",
          });
          return;
        }
        setPage({ kind: "ready", card });
      } catch (cause) {
        if (!active) {
          return;
        }
        setPage(classifyRpcError(cause));
      }
    };

    void loadCard();
    const { data } = api.auth.onAuthStateChange(() => {
      void loadCard();
    });
    return () => {
      active = false;
      data.subscription.unsubscribe();
    };
  }, [api, supabaseUrl, supabaseAnonKey]);

  useEffect(() => {
    if (page.kind !== "ready" || page.card.expires_at === null) {
      setSecondsRemaining(null);
      return;
    }
    const updateCountdown = (): void => {
      setSecondsRemaining(
        Math.max(
          0,
          Math.ceil((Date.parse(page.card.expires_at!) - Date.now()) / 1000),
        ),
      );
    };
    updateCountdown();
    const interval = window.setInterval(updateCountdown, 1000);
    return () => window.clearInterval(interval);
  }, [page]);

  const signIn = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (api === null) {
      return;
    }
    if (email.trim().toLowerCase() !== ownerEmail.toLowerCase()) {
      setPage({
        kind: "signed-out",
        message:
          "Only the configured owner email can sign in to approve cards.",
      });
      return;
    }
    setSubmitting(true);
    const { error } = await api.auth.signInWithOtp({
      email: ownerEmail,
      options: { emailRedirectTo: window.location.href },
    });
    setSubmitting(false);
    setPage(
      error
        ? { kind: "signed-out", message: error.message }
        : {
            kind: "signed-out",
            message: `A sign-in link has been sent to ${ownerEmail}. Return here after signing in.`,
          },
    );
  };

  const decide = async (decision: "approved" | "rejected") => {
    if (api === null || page.kind !== "ready" || !cardId || !token) {
      return;
    }
    setSubmitting(true);
    try {
      const cards = await api.decideCard(cardId, token, decision);
      const card = cards[0];
      if (!card) {
        setPage({
          kind: "error",
          message: "The decision RPC returned no card.",
        });
        return;
      }
      setPage({ kind: "decided", card });
    } catch (cause) {
      setPage(classifyRpcError(cause));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <main className="approval-shell">
      <header className={`environment-banner ${environment}`}>
        {environment.toUpperCase()} ACCOUNT
      </header>
      <p className="eyebrow">TRADING 212 · HUMAN-IN-THE-LOOP</p>
      <h1>Trade approval</h1>
      <p className="intro">
        Review the proposed trade carefully. Approval authorizes the worker to
        re-check the order and attempt execution; it does not guarantee a fill.
      </p>

      {page.kind === "loading" || page.kind === "loading-card" ? (
        <p role="status">Checking your sign-in and approval link…</p>
      ) : null}
      {page.kind === "configuration-error" ? (
        <Notice title="Setup required" message={page.message} />
      ) : null}
      {page.kind === "signed-out" ? (
        <section className="panel">
          <h2>Sign in as the owner</h2>
          <p>
            Approval requires a Supabase magic-link session for the configured
            owner account. The email link alone is not sufficient.
          </p>
          <form onSubmit={(event) => void signIn(event)}>
            <label htmlFor="owner-email">Owner email</label>
            <input
              autoComplete="email"
              id="owner-email"
              onChange={(event) => setEmail(event.target.value)}
              type="email"
              value={email}
            />
            <button disabled={submitting} type="submit">
              {submitting ? "Sending…" : "Send sign-in link"}
            </button>
          </form>
          {page.message ? <p role="status">{page.message}</p> : null}
        </section>
      ) : null}
      {page.kind === "wrong-owner" ? (
        <Notice
          title="Wrong account"
          message={`Sign in with the configured owner account (${ownerEmail}).`}
        />
      ) : null}
      {page.kind === "ready" ? (
        <TradeCard
          action={requestedAction}
          card={page.card}
          onDecide={decide}
          secondsRemaining={secondsRemaining}
          submitting={submitting}
        />
      ) : null}
      {page.kind === "decided" ? (
        <Notice
          title={page.card.status === "approved" ? "Approved" : "Rejected"}
          message={`This card was ${page.card.status}. The decision has been recorded.`}
        />
      ) : null}
      {page.kind === "expired" ? (
        <Notice title="Expired" message={page.message} />
      ) : null}
      {page.kind === "error" ? (
        <Notice title="Approval unavailable" message={page.message} />
      ) : null}

      <footer className="disclaimer">
        This software reads delayed public data and does arithmetic; it is not
        financial advice. Most day traders lose money.
      </footer>
    </main>
  );
}

export function TradeCard({
  action,
  card,
  onDecide,
  secondsRemaining,
  submitting,
}: {
  action: string | null;
  card: TradeCardRow;
  onDecide: (decision: "approved" | "rejected") => Promise<void>;
  secondsRemaining: number | null;
  submitting: boolean;
}) {
  const headlines = Array.isArray(card.headlines)
    ? card.headlines.filter(
        (
          headline,
        ): headline is { title: string; source?: string; url?: string } =>
          typeof headline === "object" &&
          headline !== null &&
          !Array.isArray(headline) &&
          typeof headline.title === "string",
      )
    : [];
  const expired = secondsRemaining === 0;
  const mover = readMoverData(card.mover_data);
  const stopChange = card.card_kind === "stop_replace";

  return (
    <section className="panel card-panel">
      <div className="card-heading">
        <div>
          <p className="eyebrow">{card.setup_name}</p>
          {card.candidate_source === "market_mover" && (
            <span className="mover-badge">Market mover</span>
          )}
          <h2>
            {stopChange ? "RAISE STOP" : card.side.toUpperCase()}{" "}
            {card.quantity}{" "}
            {formatInstrumentLabel(card.ticker, card.instrument_name)}
          </h2>
        </div>
        <span className="status-pill">{card.environment.toUpperCase()}</span>
      </div>
      {card.candidate_source === "market_mover" &&
        (mover ? (
          <p>
            {mover.source} · {mover.session} session · {formatUsd(mover.price)}{" "}
            · {mover.change_pct.toFixed(2)}% · volume{" "}
            {mover.volume.toLocaleString("en-GB")} · updated{" "}
            {Number.isFinite(Date.parse(mover.updated_at))
              ? new Date(mover.updated_at).toLocaleString("en-GB", {
                  timeZone: "Europe/London",
                })
              : "unknown"}{" "}
            London time
          </p>
        ) : (
          <p>Market-mover snapshot details are unavailable.</p>
        ))}
      {stopChange ? (
        <>
          <p>
            Approving cancels the current stop and places the new one. If that
            fails, the old stop is restored. This never sells at market. The
            position is briefly unprotected during the change.
          </p>
          <dl className="trade-details">
            <div>
              <dt>Current stop</dt>
              <dd>{formatMaybeUsd(card.previous_stop_price ?? null)}</dd>
            </div>
            <div>
              <dt>New stop</dt>
              <dd>{formatMaybeUsd(card.stop_price)}</dd>
            </div>
            <div>
              <dt>Target</dt>
              <dd>{formatMaybeUsd(card.target_price)}</dd>
            </div>
            <div>
              <dt>Last trade when proposed</dt>
              <dd>{formatUsd(card.reference_price)}</dd>
            </div>
            <div>
              <dt>Expires in</dt>
              <dd>{formatCountdown(secondsRemaining)}</dd>
            </div>
          </dl>
        </>
      ) : (
        <dl className="trade-details">
          <div>
            <dt>Reference price</dt>
            <dd>{formatUsd(card.reference_price)}</dd>
          </div>
          {card.side === "sell" ? (
            <div>
              <dt>Estimated unrealised P&L at reference</dt>
              <dd>
                {card.estimated_pnl_gbp == null ? (
                  "Unavailable"
                ) : (
                  <span className={pnlClass(card.estimated_pnl_gbp)}>
                    {formatSignedGbp(card.estimated_pnl_gbp)}
                  </span>
                )}
                <small> Estimate; fill, FX and charges may differ.</small>
              </dd>
            </div>
          ) : null}
          <div>
            <dt>Entry type</dt>
            <dd>
              {card.entry_type}
              {card.limit_price === null
                ? ""
                : ` · ${formatUsd(card.limit_price)}`}
            </dd>
          </div>
          <div>
            <dt>Stop</dt>
            <dd>{formatMaybeUsd(card.stop_price)}</dd>
          </div>
          <div>
            <dt>Target</dt>
            <dd>{formatMaybeUsd(card.target_price)}</dd>
          </div>
          <div>
            <dt>Maximum loss</dt>
            <dd>£{card.max_loss_gbp.toFixed(2)}</dd>
          </div>
          <div>
            <dt>Time Machine target odds</dt>
            <dd>
              {card.time_machine_odds === null
                ? "Not available"
                : `${card.time_machine_odds.toFixed(2)}%`}
            </dd>
          </div>
          <div>
            <dt>Expires in</dt>
            <dd>{formatCountdown(secondsRemaining)}</dd>
          </div>
        </dl>
      )}
      <p className="fingerprint">
        Order fingerprint <code>{card.fingerprint}</code>
      </p>
      {stopChange ? null : <h3>Top headlines</h3>}
      {stopChange ? null : headlines.length ? (
        <ul className="headlines">
          {headlines.map((headline, index) => (
            <li key={`${headline.title}-${index}`}>
              {headline.url ? (
                <a href={headline.url} rel="noreferrer" target="_blank">
                  {headline.title}
                </a>
              ) : (
                headline.title
              )}
              {headline.source ? ` · ${headline.source}` : ""}
            </li>
          ))}
        </ul>
      ) : (
        <p>No headlines were returned for this candidate.</p>
      )}
      <div className="decision-actions">
        <button
          className="approve-button"
          disabled={submitting || expired}
          onClick={() => void onDecide("approved")}
          type="button"
        >
          {submitting && action === "approve" ? "Recording…" : "Approve"}
        </button>
        <button
          className="reject-button"
          disabled={submitting || expired}
          onClick={() => void onDecide("rejected")}
          type="button"
        >
          {submitting && action === "reject" ? "Recording…" : "Reject"}
        </button>
      </div>
      {expired ? (
        <p className="error-text" role="alert">
          This card has expired. No decision can be recorded.
        </p>
      ) : null}
    </section>
  );
}

function Notice({ title, message }: { title: string; message: string }) {
  return (
    <section className="panel" role="status">
      <h2>{title}</h2>
      <p>{message}</p>
    </section>
  );
}

function classifyRpcError(cause: unknown): PageState {
  const message =
    cause instanceof Error ? cause.message : "The approval request failed.";
  if (/already been used|not awaiting a decision/i.test(message)) {
    return {
      kind: "expired",
      message: "This approval link has already been used.",
    };
  }
  if (/expired|no longer awaiting approval/i.test(message)) {
    return { kind: "expired", message: "This approval link has expired." };
  }
  if (/only owner|owner_email|not authorized/i.test(message)) {
    return { kind: "wrong-owner" };
  }
  return { kind: "error", message };
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatSignedGbp(value: number): string {
  const sign = value > 0 ? "+" : value < 0 ? "−" : "";
  return `${sign}£${Math.abs(value).toFixed(2)}`;
}

function pnlClass(value: number): string | undefined {
  return value > 0 ? "positive" : value < 0 ? "negative" : undefined;
}

function formatMaybeUsd(value: number | null): string {
  return value === null ? "Not set" : formatUsd(value);
}

function formatCountdown(seconds: number | null): string {
  if (seconds === null) {
    return "—";
  }
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}
