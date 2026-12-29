import { Fragment, useCallback, useEffect, useId, useState } from "react";
import type { FormEvent } from "react";
import {
  formatInstrumentLabel,
  type AuditLogRow,
  type DayStateRow,
  type OrderRow,
  type PositionSnapshotRow,
  type TradeCardRow,
  type WatchlistRow,
} from "@t212/core/browser";
import botConfig from "../../../config/bot.config.json";
import ConfigPage, { Help, WorkerBadge } from "./ConfigPage.js";
import { useWorkerControl } from "./control.js";
import { browserApi } from "./supabase.js";
import { addWatchlistTicker } from "./watchlist.js";
import { getPositionPlan } from "./position-plan.js";
import PnlPage from "./PnlPage.js";

type DashboardPage =
  "approvals" | "today" | "watchlist" | "config" | "audit" | "pnl";
type AuthState =
  | { kind: "checking" }
  | { kind: "signed-out"; message: string | null }
  | { kind: "wrong-owner" }
  | { kind: "dashboard-setup-error"; message: string }
  | { kind: "owner" }
  | { kind: "configuration-error"; message: string };

interface DashboardData {
  killSwitch: boolean;
  safetyChecks: boolean | null;
  cards: TradeCardRow[];
  positions: PositionSnapshotRow[];
  orders: OrderRow[];
  dayState: DayStateRow | null;
  watchlist: WatchlistRow[];
  audit: AuditLogRow[];
}

const environment = import.meta.env.VITE_T212_ENV === "live" ? "live" : "demo";
const ownerEmail = import.meta.env.VITE_OWNER_EMAIL ?? "";
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL ?? "";
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? "";
const pageNames: { id: DashboardPage; label: string }[] = [
  { id: "config", label: "Control Centre" },
  { id: "approvals", label: "Approvals" },
  { id: "today", label: "Today" },
  { id: "audit", label: "Audit Log" },
  { id: "watchlist", label: "Watchlist" },
  { id: "pnl", label: "P&L tracker" },
];

export function DashboardNavigation({
  page,
  now,
}: {
  page: DashboardPage;
  now: number;
}) {
  const newYorkTime = new Intl.DateTimeFormat("en-GB", {
    timeZone: "America/New_York",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).format(now);

  return (
    <nav aria-label="Dashboard pages" className="dashboard-nav">
      {pageNames.map((item) => (
        <a
          aria-current={page === item.id ? "page" : undefined}
          className={page === item.id ? "active" : ""}
          href={`#${item.id}`}
          key={item.id}
        >
          {item.label}
        </a>
      ))}
      <time className="dashboard-clock" dateTime={new Date(now).toISOString()}>
        New York (ET) {newYorkTime}
      </time>
    </nav>
  );
}

export default function Dashboard() {
  const api = browserApi;
  const [auth, setAuth] = useState<AuthState>({ kind: "checking" });
  const [email, setEmail] = useState(ownerEmail);
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [data, setData] = useState<DashboardData | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [page, setPage] = useState<DashboardPage>(readPageFromHash);
  const [now, setNow] = useState(Date.now());
  const [dailyLimit, setDailyLimit] = useState(
    botConfig.risk.dailyLossLimitGbp,
  );
  const worker = useWorkerControl(auth.kind === "owner");

  useEffect(() => {
    if (!supabaseUrl || !supabaseAnonKey || !ownerEmail) {
      setAuth({
        kind: "configuration-error",
        message:
          "Set VITE_SUPABASE_URL, VITE_SUPABASE_ANON_KEY, and VITE_OWNER_EMAIL to use the dashboard.",
      });
      return;
    }
    if (api === null) {
      return;
    }
    let active = true;
    const updateAuth = (
      session: {
        user: { email?: string | null };
      } | null,
    ): void => {
      if (!active) {
        return;
      }
      if (!session) {
        setAuth({ kind: "signed-out", message: null });
        return;
      }
      setAuth(
        session.user.email?.toLowerCase() === ownerEmail.toLowerCase()
          ? { kind: "owner" }
          : { kind: "wrong-owner" },
      );
    };

    void api.auth.getSession().then(({ data: sessionData, error }) => {
      if (!active) {
        return;
      }
      if (error) {
        setAuth({ kind: "signed-out", message: error.message });
        return;
      }
      updateAuth(sessionData.session);
    });
    const { data: authData } = api.auth.onAuthStateChange((_event, session) => {
      updateAuth(session);
    });
    return () => {
      active = false;
      authData.subscription.unsubscribe();
    };
  }, [api]);

  const refresh = useCallback(async (): Promise<void> => {
    if (api === null || auth.kind !== "owner") {
      return;
    }
    setRefreshing(true);
    try {
      const killSwitch = await api.getKillSwitch();
      const [
        safetyChecks,
        cards,
        positions,
        orders,
        dayStates,
        watchlist,
        audit,
      ] = await Promise.all([
        api.getSafetyChecks().catch(() => null),
        api.getDashboardCards(environment),
        api.getDashboardPositions(environment),
        api.getOrders(null, 500, environment),
        api.getDayState(getNewYorkDate(), environment),
        api.getWatchlist(),
        api.getAuditLog(500, null, environment),
      ]);
      setData({
        killSwitch,
        safetyChecks,
        cards,
        positions,
        orders,
        dayState: dayStates[0] ?? null,
        watchlist,
        audit,
      });
      setLoadError(null);
    } catch (error) {
      const message = errorMessage(error);
      if (/Only OWNER_EMAIL may perform this action/i.test(message)) {
        setAuth({
          kind: "dashboard-setup-error",
          message:
            "The signed-in email does not match the OWNER_EMAIL configured in Supabase, or that database value is unset. Set OWNER_EMAIL to the same address as VITE_OWNER_EMAIL, run npm run configure-owner from the project root, then reload this page.",
        });
      } else if (
        /permission denied for function rpc_get_day_state_for_environment/i.test(
          message,
        )
      ) {
        setAuth({
          kind: "dashboard-setup-error",
          message:
            "The authenticated role is missing permission for the dashboard day-state RPC. Apply supabase/migrations/20261216152000_phase6_dashboard_owner_access.sql in the Supabase SQL Editor, then reload this page.",
        });
      } else {
        setLoadError(message);
      }
    } finally {
      setRefreshing(false);
    }
  }, [api, auth.kind]);

  useEffect(() => {
    if (auth.kind !== "owner") {
      return;
    }
    void refresh();
    const refreshInterval = window.setInterval(() => void refresh(), 30_000);
    const clockInterval = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => {
      window.clearInterval(refreshInterval);
      window.clearInterval(clockInterval);
    };
  }, [auth.kind, refresh]);

  useEffect(() => {
    const changePage = (): void => setPage(readPageFromHash());
    window.addEventListener("hashchange", changePage);
    return () => window.removeEventListener("hashchange", changePage);
  }, []);

  const signIn = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (api === null) {
      return;
    }
    if (email.trim().toLowerCase() !== ownerEmail.toLowerCase()) {
      setAuth({
        kind: "signed-out",
        message: "Only the configured owner email can sign in.",
      });
      return;
    }
    setAuthSubmitting(true);
    const { error } = await api.auth.signInWithOtp({
      email: ownerEmail,
      options: { emailRedirectTo: window.location.origin },
    });
    setAuthSubmitting(false);
    setAuth(
      error
        ? { kind: "signed-out", message: error.message }
        : {
            kind: "signed-out",
            message: `A sign-in link has been sent to ${ownerEmail}. Return here after signing in.`,
          },
    );
  };

  const signOut = async (): Promise<void> => {
    if (api !== null) {
      const { error } = await api.auth.signOut();
      if (error) {
        setLoadError(error.message);
      }
    }
  };

  if (auth.kind === "checking") {
    return (
      <main className="dashboard-auth">
        <EnvironmentBanner />
        <p role="status">Checking your owner sign-in…</p>
      </main>
    );
  }
  if (auth.kind === "configuration-error") {
    return (
      <main className="dashboard-auth">
        <EnvironmentBanner />
        <Notice title="Dashboard setup required" message={auth.message} />
      </main>
    );
  }
  if (auth.kind === "wrong-owner") {
    return (
      <main className="dashboard-auth">
        <EnvironmentBanner />
        <Notice
          title="Wrong account"
          message={`Sign in with the configured owner account (${ownerEmail}).`}
        />
        <button className="secondary-button" onClick={() => void signOut()}>
          Sign out
        </button>
      </main>
    );
  }
  if (auth.kind === "dashboard-setup-error") {
    return (
      <main className="dashboard-auth">
        <EnvironmentBanner />
        <Notice
          title="Supabase dashboard setup required"
          message={auth.message}
        />
        <button
          className="secondary-button"
          onClick={() => window.location.reload()}
          type="button"
        >
          Reload after fixing setup
        </button>
      </main>
    );
  }
  if (auth.kind === "signed-out") {
    return (
      <main className="dashboard-auth">
        <EnvironmentBanner />
        <p className="eyebrow">TRADING 212 · HUMAN-IN-THE-LOOP</p>
        <h1>Owner dashboard</h1>
        <section className="panel">
          <h2>Sign in as the owner</h2>
          <p>
            Dashboard data and controls are available only to the configured
            owner account.
          </p>
          <form onSubmit={(event) => void signIn(event)}>
            <label htmlFor="dashboard-owner-email">Owner email</label>
            <input
              autoComplete="email"
              id="dashboard-owner-email"
              onChange={(event) => setEmail(event.target.value)}
              type="email"
              value={email}
            />
            <button disabled={authSubmitting} type="submit">
              {authSubmitting ? "Sending…" : "Send sign-in link"}
            </button>
          </form>
          {auth.message ? <p role="status">{auth.message}</p> : null}
        </section>
      </main>
    );
  }

  return (
    <main className="dashboard-shell">
      <EnvironmentBanner />
      <header className="dashboard-header">
        <div>
          <p className="eyebrow">TRADING 212 · HUMAN-IN-THE-LOOP</p>
          <h1>Day bot dashboard</h1>
          <p className="intro">
            Delayed public data and arithmetic only — this is not financial
            advice. Most day traders lose money.
          </p>
        </div>
        <div className="header-controls">
          <WorkerBadge status={worker.status} />
          <span
            className={data?.killSwitch ? "switch-state on" : "switch-state"}
          >
            Kill switch: {data?.killSwitch ? "ON" : "OFF"}
          </span>
          <button
            className={data?.killSwitch ? "secondary-button" : "danger-button"}
            disabled={data === null || refreshing}
            onClick={() => void changeKillSwitch()}
            type="button"
          >
            {data?.killSwitch ? "Disable kill switch" : "Enable kill switch"}
          </button>
          <button className="secondary-button" onClick={() => void signOut()}>
            Sign out
          </button>
        </div>
      </header>

      <DashboardNavigation page={page} now={now} />
      {loadError && data ? (
        <Notice title="Dashboard data unavailable" message={loadError} />
      ) : null}
      {!data ? (
        <section className="panel">
          {loadError ? (
            <>
              <p role="alert">Dashboard data could not be loaded.</p>
              <button
                className="secondary-button"
                onClick={() => void refresh()}
                type="button"
              >
                Retry
              </button>
            </>
          ) : (
            <p role="status">Loading dashboard data…</p>
          )}
        </section>
      ) : (
        <>
          {page === "approvals" ? (
            <ApprovalsPage cards={data.cards} now={now} />
          ) : null}
          {page === "today" ? (
            <TodayPage
              dailyLimit={dailyLimit}
              data={data}
              now={now}
              onRefresh={refresh}
            />
          ) : null}
          {page === "watchlist" ? (
            <WatchlistPage
              api={api}
              data={data}
              environment={environment}
              onUpdated={refresh}
            />
          ) : null}
          {/* Stays mounted so unsaved edits survive switching pages. */}
          <div hidden={page !== "config"}>
            <ConfigPage
              environment={environment}
              flags={data}
              onConfigLoaded={(config) =>
                setDailyLimit(config.risk.dailyLossLimitGbp)
              }
              onSetKillSwitch={changeKillSwitch}
              onSetSafetyChecks={changeSafetyChecks}
              worker={worker}
            />
          </div>
          {page === "audit" ? <AuditPage rows={data.audit} /> : null}
          {page === "pnl" && api ? (
            <PnlPage
              api={api}
              endDate={getNewYorkDate()}
              environment={environment}
            />
          ) : null}
        </>
      )}
      <footer className="disclaimer">
        Prices come from delayed public data. This software is not financial
        advice, does not guarantee execution prices, and most day traders lose
        money.
      </footer>
    </main>
  );

  async function changeKillSwitch(): Promise<void> {
    if (api === null || data === null) {
      return;
    }
    const enabled = !data.killSwitch;
    const action = enabled ? "ENABLE" : "DISABLE";
    if (
      !window.confirm(
        `${action} the kill switch for the bot? ${enabled ? "Scanning, notifications, and new execution will stop." : "The worker may resume normal activity."}`,
      )
    ) {
      return;
    }
    try {
      await api.setKillSwitch(enabled, environment);
      await refresh();
    } catch (error) {
      setLoadError(errorMessage(error));
    }
  }

  async function changeSafetyChecks(enabled: boolean): Promise<void> {
    if (
      api === null ||
      !window.confirm(
        enabled
          ? "ENABLE safety checks?"
          : `DISABLE safety checks on the ${environment.toUpperCase()} account? The kill switch, loss limits, trade limit and pre-order checks will not be enforced.`,
      )
    ) {
      return;
    }
    try {
      await api.setSafetyChecks(enabled, environment);
      await refresh();
    } catch (error) {
      setLoadError(errorMessage(error));
    }
  }
}

function EnvironmentBanner() {
  return (
    <header className={`environment-banner ${environment}`}>
      {environment.toUpperCase()} ACCOUNT
    </header>
  );
}

export function ApprovalsPage({
  cards,
  now,
}: {
  cards: TradeCardRow[];
  now: number;
}) {
  const activeCards = cards.filter((card) =>
    ["notified", "approved", "executing", "entry_filled", "protected"].includes(
      card.status,
    ),
  );
  return (
    <section className="page-content">
      <div className="section-heading">
        <div>
          <p className="eyebrow">REVIEW QUEUE</p>
          <h2>Approvals</h2>
        </div>
        <span className="status-pill">{activeCards.length} active</span>
      </div>
      <p className="intro">
        Decisions remain in the signed approval email link. No approval token is
        exposed in this dashboard.
      </p>
      {activeCards.length === 0 ? (
        <EmptyState message="There are no active trade cards." />
      ) : (
        <div className="card-grid">
          {activeCards.map((card) => {
            const expiresAt = card.expires_at
              ? Date.parse(card.expires_at)
              : Number.NaN;
            const countdown =
              Number.isFinite(expiresAt) &&
              ["notified", "approved"].includes(card.status)
                ? formatCountdown(
                    Math.max(0, Math.ceil((expiresAt - now) / 1000)),
                  )
                : "—";
            return (
              <article className="panel" key={card.id}>
                <div className="card-heading">
                  <div>
                    <p className="eyebrow">{card.setup_name}</p>
                    {card.candidate_source === "market_mover" && (
                      <span className="mover-badge">Market mover</span>
                    )}
                    <h3>
                      {card.card_kind === "stop_replace"
                        ? "RAISE STOP"
                        : card.side.toUpperCase()}{" "}
                      {card.quantity}{" "}
                      {formatInstrumentLabel(card.ticker, card.instrument_name)}
                    </h3>
                  </div>
                  <span className="status-pill">
                    {card.status.replaceAll("_", " ")}
                  </span>
                </div>
                <dl className="compact-details">
                  {card.card_kind === "stop_replace" ? (
                    <div>
                      <dt>Stop change</dt>
                      <dd>
                        {card.previous_stop_price == null
                          ? "—"
                          : formatUsd(card.previous_stop_price)}
                        {" → "}
                        {card.stop_price === null
                          ? "—"
                          : formatUsd(card.stop_price)}
                      </dd>
                    </div>
                  ) : (
                    <>
                      <div>
                        <dt>Reference</dt>
                        <dd>{formatUsd(card.reference_price)}</dd>
                      </div>
                      {card.side === "sell" ? (
                        <div>
                          <dt>Est. unrealised P&L</dt>
                          <dd>
                            {card.estimated_pnl_gbp == null ? (
                              "Unavailable"
                            ) : (
                              <PnlValue value={card.estimated_pnl_gbp} />
                            )}
                          </dd>
                        </div>
                      ) : null}
                      <div>
                        <dt>Maximum loss</dt>
                        <dd>£{card.max_loss_gbp.toFixed(2)}</dd>
                      </div>
                    </>
                  )}
                  <div>
                    <dt>Expires in</dt>
                    <dd>{countdown}</dd>
                  </div>
                </dl>
                {card.status === "notified" ? (
                  <p className="muted">Use the approval link in the email.</p>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}

export function TodayPage({
  dailyLimit,
  data,
  now,
  onRefresh,
}: {
  dailyLimit: number;
  data: DashboardData;
  now: number;
  onRefresh: () => Promise<void>;
}) {
  const state = data.dayState;
  const lossUsed = state ? Math.max(0, -state.daily_pnl_gbp) : 0;
  const limitPct = Math.min(100, (lossUsed / dailyLimit) * 100);
  const latestScan = data.audit.find((row) =>
    ["scan.completed", "scan.gated"].includes(row.event_type),
  );
  const skipped = data.audit.filter((row) =>
    [
      "candidate.skipped",
      "candidate.card_failed",
      "candidate.duplicate",
      "scan.gated",
    ].includes(row.event_type),
  );
  const cardsById = new Map(data.cards.map((card) => [card.id, card]));
  const todayKey = getLondonDateKey(now);
  const yesterdayKey = getPreviousDateKey(todayKey);

  return (
    <section className="page-content">
      <div className="section-heading">
        <div>
          <p className="eyebrow">{formatLondonTime(now)}</p>
          <h2>Today</h2>
        </div>
        <button className="secondary-button" onClick={() => void onRefresh()}>
          Refresh
        </button>
      </div>
      <div className="metric-grid">
        <Metric
          label="Daily P&L"
          value={state ? formatGbp(state.daily_pnl_gbp) : "No baseline"}
          detail={
            state
              ? `Start equity £${state.starting_equity_gbp.toFixed(2)}`
              : "The worker has not initialized today's baseline."
          }
        />
        <Metric
          label="Loss limit used"
          value={state ? `${limitPct.toFixed(0)}%` : "—"}
          detail={`£${lossUsed.toFixed(2)} of £${dailyLimit.toFixed(2)}`}
          progress={limitPct}
        />
        <Metric
          label="Committed risk"
          value={state ? `£${state.committed_risk_gbp.toFixed(2)}` : "—"}
          detail={state?.halted ? "Trading day halted" : "Daily state active"}
          warning={state?.halted ?? false}
        />
        <Metric
          label="Latest scan"
          value={latestScan ? latestScan.event_type.replace("scan.", "") : "—"}
          detail={
            latestScan
              ? `Updated ${formatLondonTime(Date.parse(latestScan.occurred_at))}`
              : "No scan has been recorded."
          }
        />
      </div>

      <PremarketMoversPanel audit={data.audit} />

      <section className="panel">
        <div className="section-heading">
          <h3>Open positions</h3>
          <span className="muted">
            {data.positions.length} · broker snapshot refreshed by worker
          </span>
        </div>
        {data.positions.length === 0 ? (
          <EmptyState message="No open positions in the latest broker snapshot." />
        ) : (
          <>
            <p className="muted">
              Plan values require one matching filled entry for the entire
              position. Stop and maximum loss are from the original card, not
              proof of protection; maximum loss may differ after a partial fill.
              Target profit is an estimate based on the fill and snapshot
              GBP/USD rate, which may be delayed, excluding fees and future FX
              changes; it is not guaranteed.
            </p>
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Ticker</th>
                    <th>Shares</th>
                    <th>Available</th>
                    <th>Fill price</th>
                    <th>Stop price</th>
                    <th>Current price</th>
                    <th>Target price</th>
                    <th>Max loss</th>
                    <th>Target profit(£)</th>
                    <th>Target profit(%)</th>
                    <th>Unrealized P&L</th>
                    <th>Snapshot</th>
                  </tr>
                </thead>
                <tbody>
                  {data.positions.map((position) => {
                    const plan = getPositionPlan(
                      position,
                      data.cards,
                      data.orders,
                    );
                    return (
                      <tr key={position.instrument_ticker}>
                        <td>{displayTicker(position.ticker)}</td>
                        <td>{formatQuantity(position.quantity)}</td>
                        <td>{formatQuantity(position.quantity_available)}</td>
                        <td>{formatPlanPrice(plan?.fillPrice)}</td>
                        <td>{formatPlanPrice(plan?.stopPrice)}</td>
                        <td>
                          <span className="current-price">
                            {formatMoney(
                              position.current_price,
                              position.currency,
                            )}
                          </span>
                        </td>
                        <td>{formatPlanPrice(plan?.targetPrice)}</td>
                        <td>{plan ? formatGbp(plan.maxLossGbp) : "—"}</td>
                        <td>
                          {plan?.targetProfitGbp == null
                            ? "—"
                            : formatGbp(plan.targetProfitGbp)}
                        </td>
                        <td>
                          {plan?.targetProfitPct == null
                            ? "—"
                            : `${plan.targetProfitPct.toFixed(2)}%`}
                        </td>
                        <td>
                          <span
                            className={
                              position.unrealized_pnl > 0
                                ? "positive"
                                : position.unrealized_pnl < 0
                                  ? "negative"
                                  : undefined
                            }
                          >
                            {formatMoney(
                              position.unrealized_pnl,
                              position.currency,
                            )}
                          </span>
                        </td>
                        <td>{formatLondonTime(Date.parse(position.as_of))}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </>
        )}
      </section>

      <section className="panel">
        <div className="section-heading">
          <h3>Recent orders</h3>
          <span className="muted">{data.orders.length} loaded</span>
        </div>
        {data.orders.length === 0 ? (
          <EmptyState message="No broker orders have been recorded." />
        ) : (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Card</th>
                  <th>Order</th>
                  <th>Side</th>
                  <th>Quantity</th>
                  <th>Status</th>
                  <th>Fill price</th>
                  <th>Realised P&L (£)</th>
                  <th>Recorded</th>
                </tr>
              </thead>
              <tbody>
                {data.orders.slice(0, 100).map((order, index, orders) => {
                  const dayKey = getLondonDateKey(Date.parse(order.created_at));
                  const previousOrder =
                    index === 0 ? undefined : orders.at(index - 1);
                  const previousDayKey = previousOrder
                    ? getLondonDateKey(Date.parse(previousOrder.created_at))
                    : null;
                  const dayLabel =
                    dayKey === todayKey
                      ? "Today"
                      : dayKey === yesterdayKey
                        ? "Yesterday"
                        : dayKey === null
                          ? "Date unavailable"
                          : formatLondonDate(Date.parse(`${dayKey}T12:00:00Z`));
                  const card = cardsById.get(order.card_id);
                  return (
                    <Fragment key={order.id}>
                      {dayKey !== previousDayKey && (
                        <tr className="day-separator">
                          <th colSpan={8} scope="rowgroup">
                            {dayLabel}
                          </th>
                        </tr>
                      )}
                      <tr>
                        <td>{card?.ticker ?? order.card_id.slice(0, 8)}</td>
                        <td>{order.order_type}</td>
                        <td>{order.side}</td>
                        <td>{formatQuantity(order.quantity)}</td>
                        <td>
                          {order.status === "filled" ? (
                            <span className="order-status-filled">
                              {order.status}
                            </span>
                          ) : (
                            order.status
                          )}
                        </td>
                        <td>
                          {order.fill_price === null
                            ? "—"
                            : formatUsd(order.fill_price)}
                        </td>
                        <td>
                          {order.status === "filled" &&
                          order.realised_pnl_gbp != null ? (
                            <PnlValue value={order.realised_pnl_gbp} />
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {formatLondonTime(Date.parse(order.created_at))}
                        </td>
                      </tr>
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="panel">
        <div className="section-heading">
          <h3>Skipped and blocked candidates</h3>
          <span className="muted">{skipped.length} recent events</span>
        </div>
        {skipped.length === 0 ? (
          <EmptyState message="No skipped or blocked candidates in the recent audit window." />
        ) : (
          <ul className="event-list">
            {skipped.slice(0, 30).map((event) => (
              <li key={event.id}>
                <time>{formatLondonTime(Date.parse(event.occurred_at))}</time>
                <strong>{event.event_type}</strong>
                <span>{formatAuditDetails(event.details)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </section>
  );
}

function PremarketMoversPanel({ audit }: { audit: AuditLogRow[] }) {
  const report = audit.find(
    (event) => event.event_type === "market_movers.premarket",
  );
  if (!report) {
    return null;
  }
  const details = report.details;
  const values =
    details && typeof details === "object" && !Array.isArray(details)
      ? details.movers
      : null;
  if (!Array.isArray(values)) {
    return (
      <section className="panel">
        <h3>Pre-market movers</h3>
        <p>Report data is unavailable.</p>
      </section>
    );
  }
  const movers = values.filter(
    (
      item,
    ): item is {
      ticker: string;
      price: number;
      change_pct: number;
      volume: number;
    } =>
      item !== null &&
      typeof item === "object" &&
      !Array.isArray(item) &&
      typeof item.ticker === "string" &&
      typeof item.price === "number" &&
      typeof item.change_pct === "number" &&
      typeof item.volume === "number",
  );
  return (
    <section className="panel">
      <div className="section-heading">
        <h3>Pre-market movers</h3>
        <span className="muted">
          Snapshot {formatLondonTime(Date.parse(report.occurred_at))}
        </span>
      </div>
      <p className="muted">
        Discovery only; no pre-market orders are proposed. Data may be stale
        since the snapshot and is not guaranteed to cover every mover.
      </p>
      {movers.length === 0 ? (
        <EmptyState message="No fresh supported movers were returned." />
      ) : (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Ticker</th>
                <th>Price</th>
                <th>Change</th>
                <th>Volume</th>
              </tr>
            </thead>
            <tbody>
              {movers.map((mover) => (
                <tr key={mover.ticker}>
                  <td>{mover.ticker}</td>
                  <td>{formatUsd(mover.price)}</td>
                  <td>{mover.change_pct.toFixed(2)}%</td>
                  <td>{mover.volume.toLocaleString("en-GB")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

function WatchlistPage({
  api,
  data,
  environment: activeEnvironment,
  onUpdated,
}: {
  api: typeof browserApi;
  data: DashboardData;
  environment: "demo" | "live";
  onUpdated: () => Promise<void>;
}) {
  const [ticker, setTicker] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [instrumentNames, setInstrumentNames] = useState<
    Record<string, string | null>
  >({});
  const [namesError, setNamesError] = useState<string | null>(null);
  const enabled = data.watchlist.filter((item) => item.enabled);
  const disabled = data.watchlist.filter((item) => !item.enabled);

  useEffect(() => {
    if (api === null) {
      return;
    }
    let active = true;
    void api.getWatchlistInstrumentNames(activeEnvironment).then(
      (names) => {
        if (active) {
          setInstrumentNames(
            Object.fromEntries(
              names.map((item) => [item.ticker, item.instrument_name]),
            ),
          );
          setNamesError(null);
        }
      },
      (cause: unknown) => {
        if (active) {
          setInstrumentNames({});
          setNamesError(errorMessage(cause));
        }
      },
    );
    return () => {
      active = false;
    };
  }, [api, activeEnvironment, data.watchlist]);

  const submit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    const normalized = ticker.trim().toUpperCase();
    if (busy !== null) {
      return;
    }
    setMessage(null);
    if (api === null) {
      setError("Supabase is not configured.");
      return;
    }
    setBusy(normalized);
    setError(null);
    try {
      const result = await addWatchlistTicker(api, ticker, activeEnvironment);
      setTicker("");
      await onUpdated();
      setMessage(
        result.reenabled
          ? `${result.ticker} has been re-enabled.`
          : `${result.ticker} has been added to your watchlist.`,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  const toggle = async (item: WatchlistRow): Promise<void> => {
    if (api === null) {
      setError("Supabase is not configured.");
      return;
    }
    if (busy !== null) {
      return;
    }
    setBusy(item.ticker);
    setError(null);
    setMessage(null);
    try {
      await api.setWatchlistTicker(
        item.ticker,
        !item.enabled,
        activeEnvironment,
      );
      await onUpdated();
      setMessage(
        item.enabled
          ? `${item.ticker} has been disabled and will no longer be scanned.`
          : `${item.ticker} has been re-enabled.`,
      );
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="page-content">
      <p className="eyebrow">
        US EQUITIES ONLY · {activeEnvironment.toUpperCase()}
      </p>
      <h2>Watchlist</h2>
      <p className="intro">
        Additions are checked against the selected environment&apos;s
        worker-synced Trading 212 instrument list. Use the cross to remove a
        symbol from scanning; it remains available to re-enable.
      </p>
      {error ? (
        <p className="watchlist-message error-text" role="alert">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="watchlist-message success-text" role="status">
          {message}
        </p>
      ) : null}
      {namesError ? (
        <p className="watchlist-message error-text" role="status">
          Stock names unavailable: {namesError}
        </p>
      ) : null}
      <section className="panel">
        <h3>Add a symbol</h3>
        <form
          className="watchlist-form"
          onSubmit={(event) => void submit(event)}
        >
          <div className="watchlist-entry">
            <span className="config-field-label">
              <label htmlFor="watchlist-ticker">US stock ticker</label>
              <Help
                label="US stock ticker"
                text="Enter a US equity symbol, for example AAPL or MSFT. Symbols are checked against the selected environment's synced Trading 212 list. The watchlist is shared between environments. Adding a disabled symbol re-enables it."
              />
            </span>
            <input
              autoCapitalize="characters"
              autoComplete="off"
              id="watchlist-ticker"
              maxLength={10}
              onChange={(event) => {
                setTicker(event.target.value.toUpperCase());
                setError(null);
                setMessage(null);
              }}
              placeholder="e.g. AAPL"
              value={ticker}
            />
          </div>
          <button
            disabled={busy !== null}
            title="Add a supported symbol, or re-enable a disabled symbol."
            type="submit"
          >
            {busy !== null && busy === ticker.trim().toUpperCase()
              ? "Adding…"
              : "Add ticker"}
          </button>
        </form>
        <p className="muted">
          Refresh the selected environment&apos;s instrument list with{" "}
          <code>npm run t212:sync-instruments</code>. This sync-only command
          does not start scans or order execution.
        </p>
      </section>
      <section className="panel">
        <div className="watchlist-heading">
          <div>
            <h3>Active symbols</h3>
            <p className="muted">Symbols included in the worker&apos;s scans</p>
          </div>
          <span className="watchlist-count">
            {enabled.length} {enabled.length === 1 ? "symbol" : "symbols"}
          </span>
        </div>
        {enabled.length === 0 ? (
          <EmptyState message="No active symbols. Add a ticker to get started." />
        ) : (
          <ul className="watchlist">
            {enabled.map((item) => (
              <WatchlistCard
                busy={busy}
                item={item}
                instrumentName={instrumentNames[item.ticker]}
                key={item.ticker}
                onToggle={toggle}
              />
            ))}
          </ul>
        )}
        {disabled.length > 0 ? (
          <details className="watchlist-disabled">
            <summary>Disabled symbols ({disabled.length})</summary>
            <p className="muted">
              These symbols are saved but are not scanned.
            </p>
            <ul className="watchlist">
              {disabled.map((item) => (
                <WatchlistCard
                  busy={busy}
                  item={item}
                  instrumentName={instrumentNames[item.ticker]}
                  key={item.ticker}
                  onToggle={toggle}
                />
              ))}
            </ul>
          </details>
        ) : null}
      </section>
    </section>
  );
}

export function WatchlistCard({
  item,
  busy,
  instrumentName,
  onToggle,
}: {
  item: WatchlistRow;
  busy: string | null;
  instrumentName?: string | null | undefined;
  onToggle: (item: WatchlistRow) => Promise<void>;
}) {
  const tooltipId = useId();
  return (
    <li className={item.enabled ? "watchlist-card" : "watchlist-card disabled"}>
      <span className="watchlist-symbol">
        <strong>{formatInstrumentLabel(item.ticker, instrumentName)}</strong>
        <small>
          {busy === item.ticker
            ? "Saving…"
            : item.enabled
              ? "Active"
              : "Disabled"}
        </small>
      </span>
      <span className="watchlist-action">
        <button
          aria-describedby={tooltipId}
          aria-label={`${item.enabled ? "Remove" : "Enable"} ${item.ticker}`}
          className={item.enabled ? "watchlist-remove" : "watchlist-enable"}
          disabled={busy !== null}
          onClick={() => void onToggle(item)}
          type="button"
        >
          {item.enabled ? <span aria-hidden="true">×</span> : "Enable"}
        </button>
        <span className="watchlist-action-tip" id={tooltipId} role="tooltip">
          {item.enabled
            ? `Remove ${item.ticker} from scans. It remains saved and can be re-enabled.`
            : `Re-enable ${item.ticker} for scans, if supported in this environment.`}
        </span>
      </span>
    </li>
  );
}

function AuditPage({ rows }: { rows: AuditLogRow[] }) {
  return (
    <section className="page-content">
      <p className="eyebrow">ENVIRONMENT: {environment.toUpperCase()}</p>
      <h2>Audit log</h2>
      <p className="intro">
        Recent scans, skipped candidates, decisions, orders, fills, and safety
        events. Times are displayed in Europe/London.
      </p>
      {rows.length === 0 ? (
        <EmptyState message="No audit events have been recorded." />
      ) : (
        <div className="audit-list">
          {rows.map((row) => (
            <article className="panel audit-entry" key={row.id}>
              <div className="section-heading">
                <strong>{row.event_type}</strong>
                <time>{formatLondonTime(Date.parse(row.occurred_at))}</time>
              </div>
              <p>{formatAuditDetails(row.details)}</p>
              {row.card_id ? <small>Card {row.card_id}</small> : null}
            </article>
          ))}
        </div>
      )}
    </section>
  );
}

function Metric({
  label,
  value,
  detail,
  progress,
  warning = false,
}: {
  label: string;
  value: string;
  detail: string;
  progress?: number;
  warning?: boolean;
}) {
  return (
    <article className={`metric panel ${warning ? "warning" : ""}`}>
      <span>{label}</span>
      <strong>{value}</strong>
      <small>{detail}</small>
      {progress !== undefined ? (
        <div
          aria-label={`Loss limit ${progress.toFixed(0)} percent used`}
          className="progress-track"
          role="img"
        >
          <span style={{ width: `${progress}%` }} />
        </div>
      ) : null}
    </article>
  );
}

function EmptyState({ message }: { message: string }) {
  return <p className="empty-state">{message}</p>;
}

function Notice({ title, message }: { title: string; message: string }) {
  return (
    <section className="panel" role="status">
      <h2>{title}</h2>
      <p>{message}</p>
    </section>
  );
}

function readPageFromHash(): DashboardPage {
  const page = window.location.hash.slice(1);
  return pageNames.some((item) => item.id === page)
    ? (page as DashboardPage)
    : "today";
}

function getNewYorkDate(): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "America/New_York",
    year: "numeric",
  }).formatToParts(new Date());
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

function formatLondonTime(value: number): string {
  if (!Number.isFinite(value)) {
    return "—";
  }
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "Europe/London",
  }).format(value);
}

function getLondonDateKey(value: number): string | null {
  if (!Number.isFinite(value)) {
    return null;
  }
  const parts = new Intl.DateTimeFormat("en-GB", {
    day: "2-digit",
    month: "2-digit",
    timeZone: "Europe/London",
    year: "numeric",
  }).formatToParts(value);
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${values.year}-${values.month}-${values.day}`;
}

function getPreviousDateKey(dateKey: string | null): string | null {
  if (dateKey === null) {
    return null;
  }
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function formatLondonDate(value: number): string {
  return new Intl.DateTimeFormat("en-GB", {
    dateStyle: "medium",
    timeZone: "Europe/London",
  }).format(value);
}

function formatCountdown(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const remainder = seconds % 60;
  return `${minutes}:${String(remainder).padStart(2, "0")}`;
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function formatPlanPrice(value: number | null | undefined): string {
  return value == null
    ? "—"
    : new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: 2,
        maximumFractionDigits: 8,
      }).format(value);
}

function PnlValue({ value }: { value: number }) {
  return (
    <span
      className={value > 0 ? "positive" : value < 0 ? "negative" : undefined}
    >
      {value > 0 ? "+" : ""}
      {formatGbp(value)}
    </span>
  );
}

function formatGbp(value: number): string {
  return `${value < 0 ? "−" : ""}£${Math.abs(value).toFixed(2)}`;
}

function formatMoney(value: number, currency: string): string {
  return new Intl.NumberFormat("en-GB", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatQuantity(value: number): string {
  return new Intl.NumberFormat("en-GB", { maximumFractionDigits: 4 }).format(
    value,
  );
}

function displayTicker(ticker: string): string {
  return ticker.endsWith("_US_EQ") ? ticker.slice(0, -"_US_EQ".length) : ticker;
}

function formatAuditDetails(details: AuditLogRow["details"]): string {
  if (
    typeof details !== "object" ||
    details === null ||
    Array.isArray(details)
  ) {
    return String(details);
  }
  const values = Object.entries(details)
    .filter(([, value]) => value !== null && typeof value !== "object")
    .map(([key, value]) => `${key.replaceAll("_", " ")}: ${String(value)}`);
  return values.length ? values.join(" · ") : JSON.stringify(details);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "The request failed.";
}
