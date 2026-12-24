import { useEffect, useRef, useState } from "react";
import type { BrowserRpcApi, DayStateRow } from "@t212/core/browser";

type PnlRow = Pick<DayStateRow, "trade_date" | "daily_pnl_gbp">;
type Period = 7 | 30 | 90;
type HistoryState =
  | { status: "loading" }
  | { status: "error"; message: string }
  | { status: "ready"; rows: PnlRow[] };

const pnlFormatter = new Intl.NumberFormat("en-GB", {
  style: "currency",
  currency: "GBP",
  minimumFractionDigits: 2,
});

export function datesEndingOn(endDate: string, days: number): string[] {
  const end = new Date(`${endDate}T00:00:00Z`).getTime();
  return Array.from({ length: days }, (_, index) =>
    new Date(end - (days - 1 - index) * 86_400_000).toISOString().slice(0, 10),
  );
}

function formatDate(date: string): string {
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));
}

function formatPnl(value: number): string {
  return pnlFormatter.format(value);
}

export function PnlChart({
  rows,
  endDate,
  period,
}: {
  rows: PnlRow[];
  endDate: string;
  period: Period;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const values = new Map(
    rows.map((row) => [row.trade_date, row.daily_pnl_gbp]),
  );
  const days = datesEndingOn(endDate, period).map((date) => ({
    date,
    value: values.get(date) ?? null,
  }));
  const maxMagnitude = Math.max(
    0,
    ...days.map(({ value }) => Math.abs(value ?? 0)),
  );
  const labelWidth = Math.max(
    72,
    ...days.map(({ value }) =>
      value === null ? 0 : formatPnl(value).length * 8 + 16,
    ),
  );
  const tickEvery = period === 7 ? 1 : period === 30 ? 7 : 15;

  useEffect(() => {
    const scroll = scrollRef.current;
    if (scroll) scroll.scrollLeft = scroll.scrollWidth;
  }, [endDate, period, labelWidth]);

  return (
    <>
      {days.every(({ value }) => value === null) ? (
        <p role="status">No P&amp;L records for this period.</p>
      ) : null}
      <div className="pnl-chart-frame">
        <div className="pnl-axis" aria-hidden="true">
          {maxMagnitude > 0 ? (
            <>
              <span className="pnl-axis-label pnl-axis-high">
                {formatPnl(maxMagnitude)}
              </span>
              <span className="pnl-axis-label pnl-axis-low">
                {formatPnl(-maxMagnitude)}
              </span>
            </>
          ) : null}
          <span className="pnl-axis-label pnl-axis-zero">£0</span>
        </div>
        <div className="pnl-chart-scroll" ref={scrollRef}>
          <div
            className="pnl-chart"
            style={{ minWidth: `${Math.max(320, period * labelWidth + 48)}px` }}
          >
            <div className="pnl-plot">
              <div className="pnl-zero-line" />
              {days.map(({ date, value }, index) => {
                const label = `${date}: ${value === null ? "No record" : formatPnl(value)}`;
                const height =
                  value === null || maxMagnitude === 0
                    ? 0
                    : (Math.abs(value) / maxMagnitude) * 50;
                return (
                  <div
                    aria-label={label}
                    className="pnl-day"
                    key={date}
                    role="img"
                    tabIndex={value === null ? undefined : 0}
                    title={label}
                  >
                    {value === 0 ? (
                      <span className="pnl-zero-marker">
                        <span aria-hidden="true" className="pnl-value">
                          {formatPnl(value)}
                        </span>
                      </span>
                    ) : null}
                    {value !== null && value !== 0 ? (
                      <span
                        className={`pnl-bar ${value > 0 ? "pnl-profit" : "pnl-loss"}`}
                        style={{
                          height: `${height}%`,
                          [value > 0 ? "bottom" : "top"]: "50%",
                        }}
                      >
                        <span aria-hidden="true" className="pnl-value">
                          {formatPnl(value)}
                        </span>
                      </span>
                    ) : null}
                    <span className="pnl-date" aria-hidden="true">
                      {index % tickEvery === 0 || index === period - 1
                        ? formatDate(date)
                        : ""}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>
      <details className="pnl-data-table">
        <summary>Show daily values</summary>
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th scope="col">Trade date (New York)</th>
                <th scope="col">Daily P&amp;L</th>
              </tr>
            </thead>
            <tbody>
              {days.map(({ date, value }) => (
                <tr key={date}>
                  <td>{date}</td>
                  <td
                    className={
                      value === null || value === 0
                        ? undefined
                        : value > 0
                          ? "positive"
                          : "negative"
                    }
                  >
                    {value === null ? "No record" : formatPnl(value)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </details>
    </>
  );
}

export default function PnlPage({
  api,
  environment,
  endDate,
}: {
  api: Pick<BrowserRpcApi, "getDailyPnlHistory">;
  environment: "demo" | "live";
  endDate: string;
}) {
  const [period, setPeriod] = useState<Period>(7);
  const [history, setHistory] = useState<HistoryState>({ status: "loading" });
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    let active = true;
    let running = false;
    setHistory({ status: "loading" });
    const load = async () => {
      if (running) return;
      running = true;
      try {
        const startDate = datesEndingOn(endDate, 90)[0]!;
        const rows = await api.getDailyPnlHistory(
          environment,
          startDate,
          endDate,
        );
        if (rows.some((row) => !Number.isFinite(row.daily_pnl_gbp))) {
          throw new Error("The P&L history contains an invalid value.");
        }
        if (active) setHistory({ status: "ready", rows });
      } catch (error) {
        if (active) {
          setHistory({
            status: "error",
            message:
              error instanceof Error ? error.message : "The request failed.",
          });
        }
      } finally {
        running = false;
      }
    };
    void load();
    const timer = window.setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [api, environment, endDate, retry]);

  return (
    <section className="page-content">
      <p className="eyebrow">ENVIRONMENT: {environment.toUpperCase()}</p>
      <h2>P&amp;L tracker</h2>
      <p className="intro">
        Daily account-equity change in GBP, by New York trade date. It includes
        unrealised changes and can be affected by FX and cash movements; it is
        not realised trade profit. Values compare the latest stored equity with
        that day's first recorded baseline and may be incomplete while the
        worker is offline. Ranges include calendar days.
      </p>
      <section className="panel">
        <div className="section-heading pnl-heading">
          <h3>Daily P&amp;L</h3>
          <div aria-label="P&L date range" className="pnl-periods" role="group">
            {([7, 30, 90] as const).map((days) => (
              <button
                aria-pressed={period === days}
                className={
                  period === days ? "pnl-period-active" : "secondary-button"
                }
                key={days}
                onClick={() => setPeriod(days)}
                type="button"
              >
                {days} days
              </button>
            ))}
          </div>
        </div>
        <p className="muted">
          Green: gain · Red: loss · Dot: zero · Empty: no stored record. Hover
          or focus a day for its value. Scroll left for older dates.
        </p>
        {history.status === "loading" ? (
          <p role="status">Loading P&amp;L history…</p>
        ) : null}
        {history.status === "error" ? (
          <div role="alert">
            <p>Could not load P&amp;L history: {history.message}</p>
            <button
              className="secondary-button"
              onClick={() => setRetry((value) => value + 1)}
              type="button"
            >
              Retry
            </button>
          </div>
        ) : null}
        {history.status === "ready" ? (
          <PnlChart endDate={endDate} period={period} rows={history.rows} />
        ) : null}
      </section>
    </section>
  );
}
