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
- **Phase 5 is not live-certified:** no live orders have been validated. Verify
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

To exercise the full fixture pipeline without Supabase, broker credentials, or
network access:

```powershell
npm run offline --workspace @t212/worker
```

The offline fixture uses a clearly synthetic GBP/USD rate, not a current quote.
Candidate de-duplication and the pack's local news/risk state are kept under
`.runtime/worker/` and ignored by Git.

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
reconciliation, and the atomic daily-trade-limit claim RPC.

Set the owner email once through the worker RPC using the service-role key
before enabling owner-only dashboard functions. Approval tokens are hashed
inside Postgres and are never returned by an RPC. Keep the Supabase service-role
key in the worker environment only.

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

## Order execution and daily risk (Phase 5)

The worker claims only approved, unexpired cards. It rechecks the kill switch,
daily halt and trade limit, card fingerprint, price freshness/drift, position
size, and pending-order conflicts before submission. Broker writes are never
automatically retried: a durable execution intent is stored first, and
uncertain submissions halt the day and require reconciliation rather than a
blind resend. Approved entries are polled at one-second-or-slower intervals;
unfilled orders are cancelled at `order.executionTimeoutSeconds`. A confirmed
entry fill is followed by a protective stop. Target, flat-by-close, and
emergency flatten actions are separate sell cards and still require explicit
approval.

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
