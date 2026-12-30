# T212 Day Bot

A human-in-the-loop Trading 212 Stocks & Shares ISA assistant. The project is
an npm workspaces monorepo with Supabase RPC-only data access, approval cards,
and a demo-first order executor.

## Safety

- **Demo first:** the worker defaults to `T212_ENV=demo`. Live mode requires
  both `T212_ENV=live` and `T212_ALLOW_LIVE=true`; do not enable it until the
  demo workflow has been thoroughly tested.
- **Approval required:** no order may be sent without your explicit approval.
  Sells, protective exits, and flatten requests require approval too. Never add
  an automatic approval path.
- **API terms:** read clauses 4.2 and 11 of the Trading 212 API terms yourself
  before using the API. This software is for personal use only.
- **Not financial advice:** this software reads delayed public data and does
  arithmetic; it is not financial advice. Most day traders lose money.
- **Not live-certified:** no live orders have been validated. Verify
  the complete workflow on the demo ISA before considering any live use.

Do not put credentials in source control. `.env.example` lists variable names
only; set actual values in your local environment.

## Prerequisites

- Node.js 20.19 or newer and npm
- Python 3.8 or newer for the pack bridge

## Setup

```powershell
npm install
npm run build
npm run lint
npm test
```

The worker validates `config/bot.config.json` and the live-mode guard at
startup:

```powershell
npm run start --workspace @t212/worker
```

The web development server is available with:

```powershell
npm run dev --workspace @t212/web
```

## Candidate scans (Phase 3)

The worker schedules scans in the configured New York trading window, using
the embedded NYSE calendar and early-close times. Live scans require the
Supabase worker credentials and the selected Trading 212 environment's
read-only API credentials, plus a day-state row with starting equity for the
current trading day. Candidates are checked through the vendored
scanner, news, entry, exit, time-machine, budget, and risk tools; this phase
produces candidate proposals. In the live worker, proposals become approval
cards; orders are handled only by the Phase 5 executor after approval.
The Control Centre tab's recent worker log shows the ticker, setup, stage, and error
message when a candidate processing step fails.
Scheduled maintenance continues during a scan. Scans never overlap, including
while their results are being processed; if a scan is still running at the next
scheduled scan time, that scan is skipped with a warning.

To exercise the full fixture pipeline without Supabase, broker credentials, or
network access:

```powershell
npm run offline --workspace @t212/worker
```

### Optional Massive market movers

Market-mover discovery is disabled by default and never edits the saved
watchlist. To enable it:

1. Apply `supabase/migrations/20261224190000_market_mover_cards.sql` to the
   Supabase project used by the bot.
2. Obtain a Massive API key with **real-time US stock top-movers snapshot**
   access. Set `MASSIVE_API_KEY` in the worker's local `.env`; do not put it in
   browser variables, source control, or logs. Massive's listed Starter and
   Developer snapshot plans are delayed; check current plan entitlements.
3. Enable **Market movers** in Control Centre and restart the worker. Alternatively,
   add `"marketMovers": { "enabled": true }` to the existing config and restart.
   The existing SMTP settings are required for the pre-market email report.

On known US trading days the running worker queries gainers every 15 minutes
from 04:00 until 09:30 New York time and displays the latest report on Today.
It sends one summary at or after 09:15 when a scan succeeds, retrying failures
each minute until the open; if the worker is offline during that window, the
report is missed. To suppress duplicates after restart, the worker checks the
latest 500 audit events. Delivery and audit recording are separate, so a restart
after delivery but before audit recording can produce a duplicate. The report uses
only symbols in the broker's US instrument list with a snapshot timestamp no more than two
minutes old (or 30 seconds in the future). Timestamp checks alone do not prove
the subscription is real-time; verify your Massive plan and exchange coverage.
The broker's US instrument list does not verify each symbol's primary exchange,
so results are not restricted to NYSE- and Nasdaq-listed stocks.
These snapshots are discovery only; no pre-market approval cards or orders
are generated.

During the configured regular-session scan window, fresh supported movers are
added to the scan universe and must pass the same setup, sizing and risk checks
as watchlist candidates. Stocks already in the watchlist retain their normal
watchlist classification. A market-mover approval card is created only while
the regular market is open and its original snapshot is still fresh. Cards and
emails identify their source and include the snapshot details; all existing
approval and execution requirements remain in place. Failures are logged and
do not intentionally change watchlist scanning. The endpoint returns top
percentage gainers, not a complete list or a relative-volume ranking, and
does not guarantee execution, fills, or profits.
The existing setup scanner and price checks still use public Yahoo data; mover
cards also require a quote timestamp within the same freshness bounds, but
timestamp checks do not guarantee that upstream prices or chart data are
real-time. Execution rechecks the existing safety rules.

The offline fixture uses a clearly synthetic GBP/USD rate, not a current quote.
Candidate de-duplication and the pack's local news/risk state are kept under
`.runtime/worker/` and ignored by Git.

### P&L tracker

Apply `supabase/migrations/20261224230000_daily_pnl_history.sql` to enable the
dashboard's P&L tracker. It displays the latest stored `day_state.daily_pnl_gbp`
for each New York trade date over 7, 30, or 90 calendar days in the selected
environment. Missing records are not treated as zero. The value is account
equity change since that day's recorded baseline, not realised trading profit;
unrealised changes, FX, deposits and withdrawals can affect it. Historical data
is available only for dates recorded by the worker and may be incomplete while
the worker is offline.

## Trading 212 read-only check

Set the demo API key and secret in your local environment, then run:

```powershell
$env:T212_ENV = "demo"
npm run t212:check
```

The client uses `T212_API_KEY_DEMO` and `T212_API_SECRET_DEMO` by default.
`t212:check` reads the account summary, positions, pending orders and
instruments; it does not place or modify orders. The client validates API
responses, observes rate-limit headers, and caches the instrument list. Live
mode remains guarded by both `T212_ENV=live` and `T212_ALLOW_LIVE=true`.
The executor refreshes the instrument cache when it expires, before processing
active cards. If the refresh fails, execution pauses and reports the error.

Trading 212's account-summary limit is one request per five seconds and is
shared by all API keys for the same account. Avoid running other integrations
or the read-only check alongside the worker if they compete for that limit.
The client combines overlapping summary reads, respects rate-limit cooldowns
and does not reuse an old account summary. If a cooldown exceeds 30 seconds or
retries are exhausted, the error is surfaced and the risk monitor's existing
safety actions still apply. Review the dashboard's day status and alerts after
such an error; do not disable safety checks to bypass a halt.

To refresh the environment-specific watchlist validation snapshot without
starting the worker's scanning or execution services, run
`npm run t212:sync-instruments -- AVGO`. It requires Trading 212 credentials
for the selected environment and `SUPABASE_URL`. On Windows, the command
securely prompts for `SUPABASE_SERVICE_ROLE_KEY` if it is not already set in
the process environment; the value is not saved to `.env`. The command reports
whether the requested symbol was returned by Trading 212; an absent symbol
cannot be added to the watchlist.

## Database

The worker and web app access application data through the typed RPC wrappers
in `packages/core`; application roles have no direct table privileges. To
install the schema without the Supabase CLI or Docker, open your Supabase
project's **SQL Editor**, paste and run
`supabase/migrations/20261215213000_phase1_schema_rpc.sql` once, followed by
`supabase/migrations/20261216100000_phase4_card_idempotency.sql` and then
`supabase/migrations/20261216113000_phase5_execution.sql`. Run each complete
file once, in that order. Do not run migration files piecemeal. The SQL file
under `supabase/tests/` is a test, not a migration; do not run it as setup SQL.
Phase 5 adds environment-specific daily risk state, execution-intent
reconciliation, and the atomic daily-trade-limit claim RPC. Then run
`supabase/migrations/20261216143700_phase6_dashboard.sql` once. Phase 6 adds
owner-only dashboard RPCs, worker-synced broker positions, and the selected
environment's supported US-equity list. These migrations must be run manually
in the Supabase SQL Editor; do not use the Supabase CLI or Docker.

If Phase 6 is already installed, run
`supabase/migrations/20261216152000_phase6_dashboard_owner_access.sql` in the
SQL Editor once to grant the authenticated role access to the day-state RPC.
New installs get this grant from the Phase 6 migration.

To configure execution safety rules, run
`supabase/migrations/20261221185000_configurable_safety_checks.sql` once in
the Supabase SQL Editor. It adds the database flag `safety_checks_enabled` and
defaults it to `false`. Set it back to `true` to restore kill-switch, halted-day,
soft-loss, trade-limit, and preflight checks.

For record purging and the Control Centre's safety-checks toggle, run
`supabase/migrations/20261222090000_purge_and_owner_safety_read.sql` once in
the Supabase SQL Editor.

For estimated target profit in the positions table, run
`supabase/migrations/20261222210000_dashboard_position_fx.sql` once in the
Supabase SQL Editor, then rebuild and restart the worker. Until the migration
and a new position snapshot are available, the GBP estimate is unavailable.

For stock names on trade and watchlist cards, run
`supabase/migrations/20261229170000_instrument_names.sql` once in the
Supabase SQL Editor. Rebuild and restart the worker (or run
`npm run t212:sync-instruments`) to sync names for the selected environment.
Existing cards are backfilled with the broker's current name where available;
this may differ from the historical name. Cards without a matching name show
the ticker alone. Names are display-only and do not affect trade execution.

For profit and loss on sells, run
`supabase/migrations/20261229000000_sell_pnl.sql` once in the Supabase SQL
Editor, then rebuild and restart the worker. It adds two display-only values:

- **Realised P&L (£)** in Recent orders is the figure Trading 212 reports for a
  filled exit or stop sell, summed over its fills. The running worker fills it
  in shortly after the sale and backfills older orders found in the latest 500
  broker history items. It stays `—` when Trading 212 does not provide a
  complete GBP value.
- **Estimated unrealised P&L at reference** appears on sell approval cards
  (email, approval page and dashboard). It is calculated once, when the card is
  proposed, from the reference price, GBP/USD rate and the position's average
  GBP cost. The fill, FX rate and charges can differ. Cards created before the
  migration, or with missing inputs, show `Unavailable`.

Set `OWNER_EMAIL` to the exact email used by your Supabase Auth account and
`VITE_OWNER_EMAIL` in the web environment. Configure the database allow-list
once with `npm run configure-owner`; this uses the worker-only service-role RPC
and does not print the service-role key. The command defaults to the demo
environment; set `T212_ENV=live` only if you intend to configure that
environment's audit context. Approval tokens are hashed inside Postgres and
are never returned by an RPC. Keep the Supabase service-role key in the worker
environment only.

The worker bounds Supabase RPC requests to five seconds and retries selected
read-only RPCs briefly after connection or gateway failures. Writes are never
replayed automatically: if a write times out, its outcome may be unknown, so
inspect the dashboard, audit log and execution intents before taking further
action. Persistent network failures still raise safety alerts; check Supabase
availability, DNS and connectivity rather than disabling safety checks.

## Trade-card approvals (Phase 4)

Copy `.env.example` to the repository-root `.env` and set values locally. The
worker loads that file when it starts; Vite reads its `VITE_*` values from the
same file. The worker needs
`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `OWNER_EMAIL`,
`APPROVAL_BASE_URL`, a random `APPROVAL_HMAC_SECRET` of at least 32 bytes, and
the five `SMTP_*` settings, including `SMTP_FROM` for the sender address.
For Resend testing without a verified domain, use `onboarding@resend.dev` as
the sender and send only to the email address associated with your Resend
account. Your Gmail address can be the recipient, but not the sender unless
you own and verify its domain. Keep the service-role key, HMAC secret, and SMTP
password out of browser variables. Set the `VITE_SUPABASE_URL`,
`VITE_SUPABASE_ANON_KEY`, `VITE_T212_ENV`, and `VITE_OWNER_EMAIL` variables for
the web app; only the Supabase anon key belongs in the browser.

Enable Supabase Auth email magic links and add the approval app's local and
deployed URLs to the Auth redirect allow list. The approval email opens the
same approval page for either action; the owner must sign in and then press an
explicit decision button. The database stores only the approval-token hash,
enforces single use and expiry, and checks the authenticated owner. Configure
SMTP in Supabase Auth too if magic-link emails should be delivered through your
own provider; the worker's `SMTP_*` settings deliver trade-card messages.

Telegram is not yet enabled. Adding `telegram` to `notify.channels` deliberately
fails worker startup with a clear error; do not add Telegram credentials until
the notifier is implemented. No chat-based approval is supported.

### Dynamic stop-loss (demo only)

With `dynamicStop.enabled` and `stepPercent` 2, a protected position whose last
trade reaches 4% above the average fill price is offered a stop 2% above it; 6%
moves it to 4%, and so on. One setting applies to all orders.

**Setup**

1. Run `supabase/migrations/20261226160000_dynamic_stop_replacement.sql` in the
   Supabase SQL Editor.
2. Set `ALPACA_API_KEY_ID` and `ALPACA_API_SECRET_KEY` in `.env`. Market data
   comes from `data.alpaca.markets` (free IEX feed), not the paper trading URL.
   Never share credentials in chat, browser variables, or source control.
3. Build and restart the single worker.

**Behaviour**

- Every stop change needs its own approval card. Alpaca quote and trade data
  must be no older than `dynamicStop.marketDataMaxAgeSeconds` (1–900 seconds;
  default 120), and the bid must be at least 0.5% above the stop. This limit
  applies when proposing a change, before cancelling the old stop, and when
  checking the quote for replacement or restoration. Higher limits accept older,
  potentially unsafe prices; lower limits can prevent proposals or leave the
  position unprotected if no sufficiently fresh quote is available after
  cancellation. Restart the worker after changing it.
- After approval the worker cancels the old stop, waits for Trading 212 to
  confirm, then places the new one. If that is rejected it restores the old stop.
- While this runs, approved sell cards for the ticker wait. Sell cards remain
  market orders, and a sell already approved or executing takes priority.
- Progress is stored in `stop_replacements`, so a restarted worker continues
  where it stopped. An unconfirmed submission is looked up, never resent.
- If no stop can be confirmed, the day is halted, you are alerted, and an
  emergency sell card is emailed. Nothing is sold without approval.

**Limits**

- The position is briefly unprotected between cancel and replace, and stops can
  fill below their price on gaps.
- IEX is one exchange; its bid may differ from the price that triggers a
  Trading 212 stop.
- If an uncertain replacement stays locked, check Trading 212 first (cancel any
  stray stop), then run in the SQL Editor:
  `select app_private.resolve_stop_replacement('<replacement id>', 'note');`
  This marks the position unprotected and triggers the emergency sell card.

## Order execution and daily risk (Phase 5)

The worker claims only approved, unexpired cards. It rechecks the kill switch,
daily halt and trade limit, card fingerprint, price freshness/drift, position
size, and pending-order conflicts before submission. Order submissions are never
automatically retried: a durable execution intent is stored first, and
uncertain submissions halt the day and require reconciliation rather than a
blind resend. Approved entries are polled at one-second-or-slower intervals;
unfilled entry and exit orders are cancelled at `order.executionTimeoutSeconds`;
protective stops are not subject to that timeout. Historical sell fills with
negative quantities are normalized for reconciliation; zero-quantity records
are not treated as fills. The worker immediately
attempts a protective stop for the confirmed entry quantity. If preparation
fails, it alerts and retries preparation no sooner than 30 seconds later while
the worker remains running. A restart resets that retry delay. Uncertain broker
submissions are reconciled rather than retried. A cancelled or rejected stop
requires manual reconciliation; restarting the worker does not recreate it.
Target, flat-by-close, and
emergency flatten actions are separate sell cards and still require explicit
approval.

An approved exit first cancels only matching, ledger-known protective stops.
The worker checks the broker's active orders and history until cancellation is
confirmed, including after a restart; it will not sell while a stop's outcome is
unknown or while the position is unavailable. It alerts if reconciliation is
delayed, and may repeat the cancellation request if the broker still reports
the stop as active. If approval expires during preparation, no sell is sent;
the stop may still cancel, so review the position and stop before approving a
new exit. A stop that fills or partially fills during cancellation also blocks
the original exit. These checks apply
even when optional safety checks are disabled. An error on one card is reported
without preventing unrelated exits from being processed in the same cycle;
new entries remain subject to safety halts.

The daily risk monitor runs every 30 seconds and before scans. It records
current account equity against the New York trading-day baseline and includes
estimated stop-loss risk for open positions. The soft threshold blocks new
cards; reaching the hard limit halts the day, cancels known pending entries,
alerts through the configured channels, and proposes flatten cards. Set
`risk.dailyLossLimitGbp`, `risk.softLimitPct`, `risk.maxTradesPerDay`, and
`risk.maxPositionGbp` deliberately in `config/bot.config.json`.

For demo execution, configure the selected demo API key with the Trading 212
`orders:execute` and `history:orders` scopes in addition to the account,
instrument, position, and pending-order read scopes. Validate only against the
demo ISA; do not use live credentials as a test substitute. The worker reads
`T212_API_KEY_DEMO` / `T212_API_SECRET_DEMO` by default, plus the Supabase
service-role and approval/SMTP settings described above. Keep all of these
values local and never place them in browser variables or logs.

The executor uses delayed public quotes for checks and arithmetic; it does not
guarantee execution prices or eliminate market risk. Review the Trading 212 API
terms and configured limits before running it, and keep the kill switch
available. This is not financial advice; most day traders lose money.

## Dashboard and go-live hardening (Phase 6)

The web app provides Control Centre, Approvals, Today, Audit Log, Watchlist, and
P&L tracker pages. The navigation clock displays New York time (ET).
Sign in with the configured Supabase Auth owner account. It reads and changes
application state only through owner-checked RPC functions. The environment
banner is green for demo and red for live. Today shows the risk monitor's latest
broker-position snapshot, daily P&L, recorded orders, scan status, and recent
skipped/blocked candidates. Position plan details are shown only when one
filled entry matches the position quantity and average price (within one cent),
and the position snapshot is at or after the recorded fill. Unmatched or
ambiguous details are unavailable. The stop and maximum loss are planned
values, not confirmation of an active stop; maximum loss is for the original
card and may differ after a partial fill. Estimated target profit uses the recorded fill, position
quantity, and the potentially delayed snapshot GBP/USD rate, without fees or
future FX changes; it is not guaranteed. Watchlist additions are limited to
symbols in the Trading 212 US-equity instrument list last synced by the worker.
The Watchlist tab shows active tickers as cards; the red cross disables a ticker
without deleting it. Re-enable it from **Disabled symbols** or by adding it
again. The watchlist is shared between environments, while supported-symbol
validation uses the currently selected environment.

### Control Centre and worker control

Run these in two terminals, then sign in and open **Control Centre**:

```powershell
npm run control
npm run dev --workspace @t212/web
```

`npm run control` builds and starts a local control service on
`127.0.0.1:8787` (set `CONTROL_PORT` to change it). It accepts only the signed-in
`OWNER_EMAIL` account, edits `config/bot.config.json`, and starts, restarts, and
stops the worker, reporting it as starting, running, stopping, or stopped. The
Vite dev and preview servers proxy `/api` to it. A static deployment can use
the optional Supabase relay described below; without it, settings and worker
control remain local only. Position snapshots and the supported ticker list refresh when the worker
runs; the timestamp in Today indicates snapshot freshness.
Hover over a Control Centre control or focus its question-mark help button for details
and examples. Action buttons also have hover descriptions.

- Settings apply when the worker restarts. In live mode a config change also
  requires `npm run go-live:check` again before the worker will start.
- The safety-checks and kill-switch toggles are database flags and apply without
  a restart. With safety checks off, the kill switch and risk limits are **not**
  enforced.
- A worker started in its own terminal shows as running but must be stopped
  there. Stopping the control service also stops the worker it started.

#### Remote control from Vercel

The deployed dashboard can send control requests through Supabase without
exposing a port on your computer. The control service and computer must remain
running; Vercel does not run the worker.

1. Apply `supabase/migrations/20261228210000_control_relay.sql` in the
   Supabase SQL Editor. Ensure the database owner configured with
   `npm run configure-owner` is the same owner used to sign into the dashboard.
2. Set `CONTROL_RELAY_ENABLED=true` in the local `.env`, which must also contain
   `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `OWNER_EMAIL`. Never put the
   service-role key in Vercel browser variables or source control.
3. Restart `npm run control` (or `start-control.bat`). Only one control service
   should run for an environment; the relay lease can take up to 30 seconds to
   move to a restarted service.
4. Deploy the updated web app to Vercel. Its existing `VITE_SUPABASE_URL`,
   `VITE_SUPABASE_ANON_KEY`, `VITE_OWNER_EMAIL`, and `VITE_T212_ENV` values
   must point to the same Supabase project, owner, and trading environment as
   the local service. Sign in as the owner and open Control Centre.

Requests expire after 20 seconds if not claimed. A claimed request is never
automatically replayed: if its result is uncertain, check the worker and
configuration before trying again. Requests and responses, including config
and worker logs, are temporarily stored in the Supabase database. The relay
cleans up records older than ten minutes while it is running; records can
remain longer if it is stopped. Treat the Supabase project as sensitive.

### Record purging

Each `purge` entry in `config/bot.config.json` has `enabled` and
`retentionDays` (default: disabled, 1 day). The worker purges the current
environment at startup and then hourly. Deletion is permanent.

| Entry               | Deletes                                                                |
| ------------------- | ---------------------------------------------------------------------- |
| `auditLog`          | Audit events older than the retention period                           |
| `approvals`         | Approvals of rejected, expired, closed, or failed cards                |
| `executionIntents`  | Submitted or rejected intents of those finished cards                  |
| `expiredTradeCards` | Expired cards without orders or intents, together with their approvals |

### Go-live checklist

Live mode remains guarded even when `T212_ALLOW_LIVE=true`. Before attempting
live startup:

1. Complete and review at least 14 days of the full workflow on the demo ISA.
2. Set positive `risk.dailyLossLimitGbp` and `risk.maxPositionGbp` values in
   `config/bot.config.json`.
3. Restrict the live Trading 212 API key to your IP address in Trading 212's
   key settings, and verify that restriction there.
4. Keep `risk.maxSharesPerTrade` at `1` or `2` for the first live week. This
   cap is enforced on candidate creation and again before an order is sent.
5. Copy `config/go-live-checklist.example.json` to the ignored local file
   `config/go-live-checklist.json`. Enter the actual ISO-8601 start and
   completion timestamps for the 14-day demo run, and set both confirmation
   fields to `true` only after verifying the IP restriction and intending to
   enable live mode. Leave `liveTradingStartedAt` as `null` until the first live
   trading day, then record its actual ISO-8601 timestamp. These history and
   provider-setting confirmations are self-attested because Trading 212 does
   not expose them through this app.
6. In the worker environment (or local `.env`), deliberately set
   `T212_ENV=live` and `T212_ALLOW_LIVE=true`, then run:

   ```powershell
   npm run go-live:check
   ```

The script validates the dates and risk limits and writes an ignored,
config-bound pass record under `.runtime/`. The worker refuses live startup if
the checklist has not passed or if the config/checklist changes afterward;
rerun the script after any changes. Live startup blocks a share cap above two
until seven days have elapsed from the recorded live start. The checklist does not validate
the correctness of self-attested dates or the provider's IP restriction; verify
those directly yourself.

The kill switch is available in the authenticated dashboard and requires
confirmation before it is changed. Keep the dashboard configured for the same
environment as the worker. Approval cards still require an explicit owner
decision; the dashboard never exposes approval tokens.
