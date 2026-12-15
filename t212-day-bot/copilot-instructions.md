# Copilot prompt: Trading 212 broker bot

Dec 15, 2026 · @Koushik Chakrabarti

## How to use this prompt

Save sections 1 to 4 and 6 as `.github/copilot-instructions.md` in a new repo, then paste one phase from section 5 per Copilot agent session and commit when its acceptance checks pass.

### Master brief

You are a senior TypeScript engineer. Build `t212-day-bot`: a human-in-the-loop trading assistant for a Trading 212 Stocks & Shares ISA, trading US stocks only.

1. A scheduler on my laptop runs a scan at a configurable interval over my watchlist.
2. The scan reuses the open-source `day-trader-skill` Python tools (github.com/Jakeschincariol/day-trader-skill) to find setups, plan the stop and target, size the position and run the risk check.
3. Each surviving setup becomes a short-expiry trade card, sent to me by email with an approve link. A Telegram channel must be addable later through config, without changing core code.
4. Only after I approve a card does the bot place the order on Trading 212, then the protective stop. Selling and flattening need my approval too.
5. A configurable daily loss limit halts new trades when it is hit.
6. I run against the Trading 212 demo environment first, then live.

Build it in the phases in section 5, one at a time. At the end of each phase, stop, summarise what you built and wait for me. If a Trading 212 endpoint, field or behaviour is not in the official docs at docs.trading212.com, do not guess: write `TODO(verify-in-demo)` and make the code fail safe.

## Constraints and rules

These rules override anything else in this prompt and must be enforced in code, not only documented.

### Safety rules

1. **No order without approval.** The only function that calls a Trading 212 order endpoint must require an approved, unexpired trade card whose stored fingerprint still matches the order being sent. There is no auto-approve flag, no "approve all" and no bypass for tests outside a mocked client.
2. **Exits need approval too.** Sells, stops, target exits and flatten requests are trade cards like any other. A daily-loss halt never blocks an approved exit.
3. **Demo by default.** `T212_ENV=demo` unless set otherwise. Live requires `T212_ENV=live` and `T212_ALLOW_LIVE=true`, and the worker prints the environment in every log line and every email.
4. **Secrets only in environment variables.** Never log, store in the database, echo in an email or commit an API key or secret. Redact them in logs. Ship `.env.example` with names only.
5. **US stocks only.** Accept a ticker only if it resolves to a Trading 212 instrument whose ticker ends in `_US_EQ`. Reject everything else with a clear reason.
6. **Kill switch.** A database flag stops scanning, notifying and executing within one cycle. The worker checks it before every external call.
7. **Fail safe.** On any unexpected state (unknown order status, a fill that does not match, a stop that fails to place), place no further orders, alert me immediately and write an audit record.

### Trading 212 API facts to respect

- Authentication is HTTP Basic, with the API key as the username and the API secret as the password. Base URLs are `https://demo.trading212.com/api/v0` and `https://live.trading212.com/api/v0`.
- Only Invest and Stocks ISA accounts are supported. Orders execute in the account's primary currency (GBP).
- Order endpoints: market, limit, stop and stop-limit. Sells use a negative `quantity`. No bracket or OCO order is documented, so place the entry first and the protective stop only after the entry is confirmed filled.
- Rate limits apply per account, not per key. Read the `x-ratelimit-*` headers and back off. Fetching an order by id is limited to one request per second. Pending orders are capped at 50 per ticker. List endpoints use cursor pagination (limit up to 50).
- The API is in beta and the demo and live environments are separate. Treat every behaviour as unconfirmed until tested in demo.
- Trading 212 provides no market data that I have confirmed. Use the pack's Yahoo-based data for prices, and say so in the UI.

### Trading 212 API terms

The API terms restrict algorithmic trading and limit the API to personal use. This is why a human approves every order. Do not add features that remove that step, trade for anyone else's account or resell access. Add a README section that tells me to read clauses 4.2 and 11 of the API terms myself.

### Stack

- Node 20+, TypeScript in strict mode everywhere, npm workspaces.
- Web app: Vite, React and TypeScript.
- Database: Supabase Postgres. The web app and the worker call the database only through Postgres functions with `supabase.rpc()`. No direct table access from the browser, row-level security on every table.
- Validation with `zod`, tests with `vitest`, logging with `pino`, scheduling with `node-cron`, HTTP mocking with `msw`.

### Reusing the Python pack

- Vendor the repo as a git submodule at `vendor/day-trader-skill`, pinned to a commit. Do not copy or edit its files.
- Call its scripts as subprocesses with `python3 -I`, a timeout, an argument array (never a shell string) and `--json` where the script supports it. Read each skill's `SKILL.md` for the exact flags before writing a wrapper. Do not guess flags.
- Reuse the scanner, news, entry, exit, time machine, budget and risk tools. Do not use `trader-broker`: it targets Alpaca and is replaced by the Trading 212 adapter in this repo.
- The pack's sizing works in the stock's own currency. Convert the max loss and cash to USD with a GBP/USD rate before sizing, and convert back for display. Use whole shares.
- The pack's tools read only public data and need no keys. The SEC tools need `SEC_USER_AGENT` set to my name and email.

## Architecture and repo layout

A worker on the laptop scans and executes, a web app collects my approval, and Supabase holds all state behind RPC functions.

*Diagram: Nothing is ordered until you approve the card (architecture · worker, Supabase, web app, Trading 212)*

Orders flow from the laptop to Trading 212 only after the card has passed through the database and my approval.

### Flow

1. `node-cron` starts a scan inside the trading window.
2. The worker reads the watchlist and flags through RPC, then runs the pack pipeline (scanner, news, entry, exit, time machine, budget, risk) through the subprocess bridge.
3. Each surviving candidate becomes a trade card through RPC and goes to every enabled notifier.
4. I open the approval page, sign in, and approve or reject through RPC.
5. The executor claims the approved card, re-checks it, places the entry on Trading 212, and places the stop once the fill is confirmed.
6. The loss monitor tracks day P&L. A limit breach halts the day and creates flatten cards.
7. Exits (target, flat-by-close, flatten) use the same card and approval path.

### Repo layout

```text
t212-day-bot/
  apps/
    worker/              scheduler, pipeline bridge, executor, loss monitor, notifiers
    web/                 Vite React: approvals, today, watchlist, audit log
  packages/
    core/                types, zod schemas, config loader, logger, RPC wrappers
    t212/                Trading 212 client and US ticker map
  supabase/migrations/   schema and RPC functions
  config/bot.config.json limits, schedule, notifier channels
  vendor/day-trader-skill/   git submodule, pinned commit
  .env.example           variable names only
```

## Configuration and environment variables

Secrets and the environment switch live in environment variables. Everything else lives in `config/bot.config.json`, validated at startup with a `zod` schema that rejects unknown keys and out-of-range values. The worker reloads the file each cycle, so I can change limits without a restart.

### Environment variables

| Variable | Used by | Purpose |
| --- | --- | --- |
| `T212_ENV` | worker | `demo` (default) or `live` |
| `T212_ALLOW_LIVE` | worker | Must be `true` for live to work |
| `T212_API_KEY_DEMO`, `T212_API_SECRET_DEMO` | worker | Demo credentials |
| `T212_API_KEY_LIVE`, `T212_API_SECRET_LIVE` | worker | Live credentials, loaded only when live is allowed |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY` | web | Browser client, RPC calls only |
| `SUPABASE_SERVICE_ROLE_KEY` | worker | Never exposed to the browser |
| `APPROVAL_BASE_URL` | worker | Base of the approve link in emails |
| `APPROVAL_HMAC_SECRET` | worker | Signs approval tokens |
| `OWNER_EMAIL` | worker, web | The only address allowed to sign in and approve |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS` | worker | Email sending (or one provider key if you prefer) |
| `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID` | worker | Optional, read only when the Telegram channel is enabled |
| `PYTHON_BIN` | worker | Python 3.8+ interpreter, default `python3` |
| `SEC_USER_AGENT` | worker | Name and email for the pack's SEC tools |

### Config file

| Key | Default | Meaning |
| --- | --- | --- |
| `scan.intervalMinutes` | 15 | How often the scan runs inside the trading window |
| `scan.tradingWindow` | `09:45` to `15:30`, `America/New_York` | No scans or new cards outside it (14:45 to 20:30 UK time) |
| `scan.setups` | `["orb"]` | Setups to scan: `orb`, `breakout_20d`, `bull_flag`, and so on |
| `watchlist.source` | `supabase` | `supabase` or `file`. Tickers outside it are never scanned |
| `card.expiryMinutes` | 5 | Card lifetime, counted from the moment the email is sent |
| `card.maxPriceDriftPct` | 0.3 | Void an approved card if the fresh price has moved more than this from the card |
| `risk.dailyLossLimitGbp` | 50 | Hard daily loss limit |
| `risk.softLimitPct` | 70 | At this share of the limit, stop creating new cards |
| `risk.maxLossPerTradeGbp` | 15 | Loss at the stop, per trade |
| `risk.maxTradesPerDay` | 3 | Approved entries per day |
| `risk.maxPositionGbp` | 500 | Cap on position value |
| `risk.minRewardRisk` | 1 | Minimum reward to risk |
| `order.entryType` | `limit` | `limit` (marketable, with a small buffer) or `market` |
| `order.flatByNy` | `15:55` | Time that triggers a prompt to close open positions |
| `notify.channels` | `["email"]` | Add `"telegram"` later to enable it |
| `killSwitch.default` | `false` | Initial state of the kill switch |

The example values are conservative starting points for demo testing. I choose the real numbers.

## Build phases

Paste one phase at a time. Each ends with acceptance checks that must pass before the next phase starts.

### Phase 0: Scaffold

- Create an npm workspaces monorepo: `apps/web` (Vite React TS), `apps/worker` (Node TS), `packages/core` (types, zod schemas, config loader, logger), `packages/t212` (API client), `supabase/migrations`, `config/`, `vendor/day-trader-skill` (submodule).
- Add strict `tsconfig`, ESLint, Prettier, `vitest`, `.env.example`, a config loader that validates `config/bot.config.json`, and a `pino` logger that redacts keys, secrets and tokens.
- Add a README with a safety section covering the demo-first rule, the approval rule and the API terms.

**Acceptance:** `npm run build`, `npm run lint` and `npm test` pass. The worker refuses to start with an invalid config or with `T212_ENV=live` while `T212_ALLOW_LIVE` is not `true`. A test proves a fake API key never appears in log output.

### Phase 1: Database and RPC

- Write migrations for: `watchlist`, `trade_cards`, `approvals`, `orders`, `day_state` (date, starting equity, realised and unrealised P&L, halted flag), `bot_flags` (kill switch), `audit_log`.
- A trade card has a status: `proposed`, `notified`, `approved`, `rejected`, `expired`, `executing`, `entry_filled`, `protected`, `closed`, `failed`. Enforce legal transitions inside the database functions.
- Enable row-level security on every table with no policies for `anon`. Expose only `SECURITY DEFINER` functions, called through `supabase.rpc()`, for example `rpc_get_watchlist`, `rpc_create_trade_card`, `rpc_get_card_for_approval`, `rpc_decide_card`, `rpc_claim_approved_card`, `rpc_record_order`, `rpc_update_day_state`, `rpc_set_kill_switch`, `rpc_log_event`.
- Approval tokens: store only a hash. `rpc_decide_card` must be atomic and must reject an expired card, a used token, a wrong status or a caller who is not `OWNER_EMAIL`.
- Generate TypeScript types from the schema and wrap every RPC in a typed function in `packages/core`.

**Acceptance:** Migrations apply to a fresh Supabase project. Tests show the browser role cannot read or write any table directly, an expired card cannot be approved, and approving twice fails.

### Phase 2: Trading 212 client, read-only

- Build a typed client in `packages/t212` with Basic auth, a `demo` and `live` base URL, request timeouts, retry with backoff on 429 and 5xx, a limiter driven by the `x-ratelimit-*` headers, cursor pagination and zod-validated responses.
- Implement read calls only: account and cash information, positions, pending orders, order by id and the instrument list. Use the endpoint names in the official docs and nothing else.
- Build the ticker map: filter instruments to `_US_EQ`, cache them, and expose `toT212Ticker("NVDA")` and `fromT212Ticker(...)`. Reject unknown or non-US symbols.
- Add `npm run t212:check`, which prints the environment, the account currency, the cash, the open positions and the pending orders.

**Acceptance:** `t212:check` works against my demo ISA keys. Contract tests with recorded fixtures cover 401, 429 with backoff, pagination and an unknown ticker. A 401 produces a clear message that mentions the ISA key problem reported by other users, and does not retry.

### Phase 3: Pack bridge and scheduled scan

- Build a subprocess runner for the Python tools (array arguments, timeout, `python3 -I`, captured output, typed errors). Wrap the scanner, news, entry, exit, time machine, budget and risk tools, and parse their JSON output and `trader/*.json` files into zod-validated types.
- Build the pipeline: read the watchlist, run the scan on it only, run news, entry, exit, time machine, budget and risk, and produce a list of `Candidate` objects. Drop any candidate the risk step blocks, and record why.
- Convert currency as described in section 2. Skip tickers that are not in the US ticker map.
- Schedule with `node-cron` from `scan.intervalMinutes`. Run only inside `scan.tradingWindow` on NYSE trading days and early closes. Use a lock so scans never overlap. Skip a cycle if the kill switch is on, the day is halted or the soft loss limit is reached.
- Do not create duplicate candidates for the same ticker and setup on the same day.
- Add an `--offline` run mode that reads the pack's saved fixtures, for tests.

**Acceptance:** An offline run turns the fixture data into candidates and reproduces the pack's example numbers. A live run on a watchlist of three tickers finishes inside the interval and logs what was scanned, what failed and what was blocked. Overlapping runs are prevented.

### Phase 4: Trade cards, email and approval page

- A trade card holds: ticker, side, quantity, reference price, entry type and limit price, stop, target, max loss in GBP, the Time Machine odds, the setup name, top headlines, the environment (`demo` or `live`), `expiresAt` and a fingerprint (SHA-256 of the canonical JSON of the order fields).
- Define `interface Notifier { send(card, approveUrl, rejectUrl): Promise<void> }`. Implement `EmailNotifier` now. Add a `TelegramNotifier` stub behind `notify.channels` that throws "not enabled" until configured. Telegram messages, when added, must only deep-link to the same approval page. No approving inside the chat.
- Approval tokens are single-use, signed with `APPROVAL_HMAC_SECRET` and expire with the card. Approving also requires a Supabase Auth session for `OWNER_EMAIL` (magic link), so the email link alone is not enough.
- Build the web approval page: card details, a live countdown, Approve and Reject buttons that call RPC functions, and clear states for expired, already decided and wrong environment.
- A worker job marks cards `expired` when time runs out and writes an audit record.

**Acceptance:** In demo, a candidate becomes a card, an email arrives with working links, approval works once, a second click fails, an expired link says so, and the card shows `DEMO` in the page and the email subject. Adding `telegram` to the channels without credentials fails at startup with a clear message.

### Phase 5: Execution and daily loss limit

- The executor claims approved cards through `rpc_claim_approved_card`. Before placing anything, it re-checks: card not expired, fingerprint matches, kill switch off, day not halted, trade count within the limit, fresh price within `card.maxPriceDriftPct`, no duplicate order in the ledger or among pending Trading 212 orders, and the sell quantity never exceeds the position.
- Place the entry through the Trading 212 client. Poll the order (at most once per second) until it is filled, cancelled or timed out. Cancel an unfilled entry at timeout.
- On a confirmed fill, immediately place the protective stop as a sell with negative quantity at the card's stop. If the stop cannot be placed, set the day to halted, alert me at once by every enabled channel and create a flatten card for my approval.
- Target hit and flat-by-close are exit cards: create them, notify me, wait for approval, then sell. Place nothing without approval.
- Daily loss monitor, every 30 seconds while positions are open and on each scan: day P&L is current equity minus the day's starting equity, using the account data from the Trading 212 API. Include the loss at the stop of every open position as committed risk.
- At `risk.softLimitPct` of the limit: create no new cards. At 100%: cancel pending entries, set the day to halted, send an alert and create flatten cards for open positions. Reset at the next trading day.
- Record every order, fill and decision in `orders` and `audit_log`. Keep a local order ledger as the duplicate-order guard, because I have not found idempotency keys in the API docs.

**Acceptance:** Against the demo ISA: an approved card places the entry, confirms the fill, places the stop and records everything. A simulated loss past the soft limit stops new cards, and past the hard limit halts the day and creates flatten cards. Killing the worker mid-order and restarting never creates a duplicate order. Unit tests cover the loss-limit math, every state transition and every re-check.

### Phase 6: Dashboard and go-live hardening

- Web pages: Approvals (pending cards with countdowns), Today (P&L against the limit, positions, orders, scan status), Watchlist editor (add and remove tickers, US only), Config (read-only view of the active config) and Audit log. Add a kill switch button with a confirmation.
- Show the environment in a banner on every page, red for live.
- Add a go-live checklist to the README and a script that verifies it: demo run completed for at least two weeks, daily loss limit configured, position cap set, API key restricted to my IP address, `T212_ALLOW_LIVE` set deliberately, first live week capped at one or two shares per trade.
- Add a log of skipped and blocked candidates so I can review what the risk step stopped.

**Acceptance:** I can run the whole loop on demo from my laptop: scan on schedule, receive the email, approve on the web page, see the order and the stop in the dashboard, and halt everything with the kill switch. The live switch refuses to start until the checklist script passes.

## Cross-cutting requirements

- **Auditability.** Every scan, candidate, block reason, card, notification, decision, order, fill and error writes an `audit_log` row with a timestamp, the environment and the card id.
- **Time.** Store UTC. Use `America/New_York` for market logic and `Europe/London` for display. Handle daylight saving changes in both zones, and the weeks when the US and UK clocks differ.
- **Idempotency.** Every worker job can run twice safely. Use database-level uniqueness and the order ledger, not in-memory flags.
- **Tests.** Unit tests for money math, fingerprints, expiry and state transitions. Mocked contract tests for the Trading 212 client. One end-to-end test on a mocked client that proves no order is sent without an approved card.
- **Errors.** Typed errors, no swallowed exceptions. Any error in the execution path ends in a safe state and an alert.
- **No hidden behaviour.** No feature flags that skip approval, no test-only code paths in production builds, no network calls outside Trading 212, Supabase, the email provider, Telegram (when enabled) and the pack's public data sources.
- **Disclaimers.** The README and the approval page say this is software that reads delayed public data and does arithmetic, not financial advice, and that most day traders lose money.

### Definition of done

1. All phases pass their acceptance checks on the demo ISA.
2. `npm run build`, `npm run lint` and `npm test` pass on a clean checkout.
3. No secret appears in the repo, the logs, the database or any email.
4. The kill switch, the soft and hard daily loss limits and the approval requirement are each proven by an automated test.
5. The README explains setup, the demo-to-live checklist and how to enable Telegram later.
