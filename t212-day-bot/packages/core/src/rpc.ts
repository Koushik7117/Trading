import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {
  AuditLogRow,
  Database,
  DayStateRow,
  ExecutionIntentRow,
  Json,
  OrderRow,
  PositionSnapshotRow,
  StopCoverageRow,
  StopReplacementRecord,
  StopReplacementRow,
  StopReplacementState,
  TradeCardRow,
  WatchlistRow,
} from "./database.types.js";
import type { TradingEnvironment } from "./environment.js";

type CreateTradeCardArgs = Omit<
  Database["public"]["Functions"]["rpc_create_trade_card"]["Args"],
  "p_environment"
> & { p_environment: TradingEnvironment };
type UpdateDayStateArgs = Omit<
  Database["public"]["Functions"]["rpc_update_day_state"]["Args"],
  "p_environment"
> & { p_environment: TradingEnvironment };

type RpcResponse<T> = PromiseLike<{
  data: T | null;
  error: { code: string; message: string } | null;
}>;

export class SupabaseRpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(`Supabase RPC failed${code ? ` (${code})` : ""}: ${message}`);
    this.name = "SupabaseRpcError";
  }
}

const retryableWorkerReads = new Set([
  "rpc_get_watchlist",
  "rpc_get_execution_cards",
  "rpc_get_execution_intents",
  "rpc_get_day_state_for_environment",
  "rpc_get_orders",
  "rpc_get_orders_for_environment",
  "rpc_get_kill_switch",
  "rpc_get_safety_checks",
  "rpc_get_stop_replacements",
  "rpc_get_stop_coverage",
]);
const workerRpcTimeoutMs = 5_000;
const workerReadRetryDelaysMs = [250, 750];

function workerRpcFetch(supabaseUrl: string): typeof fetch {
  const origin = new URL(supabaseUrl).origin;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const rpc =
      url.origin === origin && method === "POST"
        ? /\/rest\/v1\/rpc\/(rpc_[a-z0-9_]+)$/.exec(url.pathname)?.[1]
        : undefined;
    if (rpc === undefined) {
      return fetch(input, init);
    }

    const callerSignal =
      init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const retryable =
      retryableWorkerReads.has(rpc) &&
      !(input instanceof Request) &&
      (init?.body == null || typeof init.body === "string");
    for (let attempt = 0; ; attempt += 1) {
      const timeout = AbortSignal.timeout(workerRpcTimeoutMs);
      const signal = callerSignal
        ? AbortSignal.any([callerSignal, timeout])
        : timeout;
      try {
        const response = await fetch(input, { ...init, signal });
        if (
          retryable &&
          attempt < workerReadRetryDelaysMs.length &&
          [502, 503, 504].includes(response.status)
        ) {
          await response.arrayBuffer();
        } else {
          return response;
        }
      } catch (error) {
        if (callerSignal?.aborted) {
          throw error;
        }
        const networkFailure =
          error instanceof TypeError ||
          (error instanceof Error && error.name === "TimeoutError");
        if (!networkFailure && !timeout.aborted) {
          throw error;
        }
        if (!retryable || attempt >= workerReadRetryDelaysMs.length) {
          const cause = error instanceof Error ? error.cause : undefined;
          const code =
            cause !== null &&
            typeof cause === "object" &&
            "code" in cause &&
            typeof cause.code === "string" &&
            /^[A-Z][A-Z0-9_]{1,39}$/.test(cause.code)
              ? ` (${cause.code})`
              : "";
          const reason = timeout.aborted
            ? "timed out"
            : "network request failed";
          throw new Error(
            `Supabase ${rpc} ${reason}${code}.${retryable ? "" : " The operation may have been applied; reconcile before retrying."}`,
            { cause: error },
          );
        }
      }

      const wait = workerReadRetryDelaysMs[attempt];
      if (wait === undefined) {
        throw new Error(`Missing retry delay for Supabase ${rpc}.`);
      }
      await new Promise<void>((resolve) => setTimeout(resolve, wait));
    }
  };
}

async function unwrapRpc<T>(response: RpcResponse<T>): Promise<T> {
  const { data, error } = await response;
  if (error) {
    throw new SupabaseRpcError(error.code, error.message);
  }
  if (data === null) {
    throw new Error("Supabase RPC returned no data");
  }
  return data;
}

export interface BotRpcApi {
  configureOwnerEmail(
    ownerEmail: string,
    environment: TradingEnvironment,
  ): Promise<boolean>;
  getWatchlist(): Promise<WatchlistRow[]>;
  setWatchlistTicker(
    ticker: string,
    enabled: boolean,
    environment: TradingEnvironment,
  ): Promise<WatchlistRow>;
  createTradeCard(args: CreateTradeCardArgs, moverData?: Json): Promise<string>;
  markTradeCardNotified(
    cardId: string,
    rawToken: string,
    expiryMinutes: number,
  ): Promise<TradeCardRow[]>;
  expireCards(): Promise<number>;
  getCardForApproval(cardId: string, rawToken: string): Promise<TradeCardRow[]>;
  decideCard(
    cardId: string,
    rawToken: string,
    decision: "approved" | "rejected",
  ): Promise<TradeCardRow[]>;
  claimApprovedCard(
    cardId: string,
    maxTradesPerDay: number,
  ): Promise<TradeCardRow[]>;
  getExecutionCards(environment: TradingEnvironment): Promise<TradeCardRow[]>;
  getDashboardCards(environment: TradingEnvironment): Promise<TradeCardRow[]>;
  getDashboardPositions(
    environment: TradingEnvironment,
  ): Promise<PositionSnapshotRow[]>;
  syncDashboardPositions(
    environment: TradingEnvironment,
    positions: Json,
  ): Promise<boolean>;
  isSupportedTicker(
    ticker: string,
    environment: TradingEnvironment,
  ): Promise<boolean>;
  syncSupportedTickers(
    environment: TradingEnvironment,
    tickers: { symbol: string; ticker: string; name?: string | null }[],
  ): Promise<boolean>;
  beginExecutionIntent(
    args: Database["public"]["Functions"]["rpc_begin_execution_intent"]["Args"],
  ): Promise<ExecutionIntentRow[]>;
  updateExecutionIntent(
    args: Database["public"]["Functions"]["rpc_update_execution_intent"]["Args"],
  ): Promise<ExecutionIntentRow[]>;
  getExecutionIntents(cardId?: string | null): Promise<ExecutionIntentRow[]>;
  failTradeCard(cardId: string, reason: string): Promise<boolean>;
  recordOrder(
    args: Database["public"]["Functions"]["rpc_record_order"]["Args"],
  ): Promise<string>;
  updateDayState(args: UpdateDayStateArgs): Promise<DayStateRow[]>;
  initializeDayState(
    tradeDate: string,
    startingEquityGbp: number,
    environment: TradingEnvironment,
  ): Promise<DayStateRow[]>;
  updateDailyRisk(args: {
    p_trade_date: string;
    p_environment: TradingEnvironment;
    p_daily_pnl_gbp: number;
    p_committed_risk_gbp: number;
    p_halt: boolean;
  }): Promise<DayStateRow[]>;
  haltDay(
    tradeDate: string,
    environment: TradingEnvironment,
    reason: string,
  ): Promise<boolean>;
  getDayState(
    tradeDate: string,
    environment: TradingEnvironment,
  ): Promise<DayStateRow[]>;
  setKillSwitch(
    enabled: boolean,
    environment: TradingEnvironment,
  ): Promise<boolean>;
  getKillSwitch(): Promise<boolean>;
  setSafetyChecks(
    enabled: boolean,
    environment: TradingEnvironment,
  ): Promise<boolean>;
  getSafetyChecks(): Promise<boolean>;
  purgeExpiredRecords(
    args: Database["public"]["Functions"]["rpc_purge_expired_records"]["Args"],
  ): Promise<Json>;
  logEvent(
    eventType: string,
    environment: TradingEnvironment,
    cardId: string | null,
    details: Json,
  ): Promise<string>;
  getOrders(
    cardId?: string | null,
    limit?: number,
    environment?: TradingEnvironment,
  ): Promise<OrderRow[]>;
  getAuditLog(
    limit?: number,
    before?: string | null,
    environment?: TradingEnvironment,
  ): Promise<AuditLogRow[]>;
}

export interface StopRpcApi {
  createStopChangeCard(
    args: Database["public"]["Functions"]["rpc_create_stop_change_card"]["Args"],
  ): Promise<string[]>;
  getStopReplacements(
    environment: TradingEnvironment,
  ): Promise<StopReplacementRow[]>;
  getStopCoverage(environment: TradingEnvironment): Promise<StopCoverageRow[]>;
  claimStopReplacement(id: string): Promise<StopReplacementRecord[]>;
  advanceStopReplacement(
    id: string,
    expectedState: StopReplacementState,
    newState: StopReplacementState,
    errorMessage?: string | null,
  ): Promise<StopReplacementRecord[]>;
  finishStopReplacement(
    id: string,
    expectedState: StopReplacementState,
    outcome: StopReplacementState,
    brokerOrderId?: string | null,
    message?: string | null,
  ): Promise<StopReplacementRecord[]>;
  completeStopFollowup(id: string): Promise<boolean>;
}

export interface PnlRpcApi {
  setOrderRealisedPnl(
    orderId: string,
    realisedPnlGbp: number,
  ): Promise<boolean>;
  setCardEstimatedPnl(
    cardId: string,
    estimatedPnlGbp: number,
  ): Promise<boolean>;
}

export interface BrowserRpcApi extends BotRpcApi {
  auth: SupabaseClient<Database>["auth"];
  getWatchlistInstrumentNames(
    environment: TradingEnvironment,
  ): Promise<{ ticker: string; instrument_name: string | null }[]>;
  submitControlRequest(
    environment: TradingEnvironment,
    operation: string,
    payload: Json,
  ): Promise<string>;
  getControlResult(id: string): Promise<Json>;
  getDailyPnlHistory(
    environment: TradingEnvironment,
    startDate: string,
    endDate: string,
  ): Promise<Pick<DayStateRow, "trade_date" | "daily_pnl_gbp">[]>;
}

export interface ControlRelayWorkerApi {
  claimControlRequest(
    environment: TradingEnvironment,
    instanceId: string,
  ): Promise<Json>;
  finishControlRequest(id: string, response: Json): Promise<boolean>;
}

function createRpcMethods(client: SupabaseClient<Database>): BotRpcApi {
  return {
    configureOwnerEmail: (ownerEmail, environment) =>
      unwrapRpc(
        client.rpc("rpc_configure_owner_email", {
          p_owner_email: ownerEmail,
          p_environment: environment,
        }),
      ),
    getWatchlist: () => unwrapRpc(client.rpc("rpc_get_watchlist")),
    setWatchlistTicker: (ticker, enabled, environment) =>
      unwrapRpc(
        client.rpc("rpc_set_watchlist_ticker", {
          p_ticker: ticker,
          p_enabled: enabled,
          p_environment: environment,
        }),
      ),
    createTradeCard: (args, moverData) =>
      moverData !== undefined
        ? unwrapRpc(
            client.rpc("rpc_create_mover_trade_card", {
              ...args,
              p_mover_data: moverData,
            }),
          )
        : unwrapRpc(client.rpc("rpc_create_trade_card", args)),
    markTradeCardNotified: (cardId, rawToken, expiryMinutes) =>
      unwrapRpc(
        client.rpc("rpc_mark_trade_card_notified", {
          p_card_id: cardId,
          p_raw_token: rawToken,
          p_expiry_minutes: expiryMinutes,
        }),
      ),
    expireCards: () => unwrapRpc(client.rpc("rpc_expire_cards")),
    getCardForApproval: (cardId, rawToken) =>
      unwrapRpc(
        client.rpc("rpc_get_card_for_approval", {
          p_card_id: cardId,
          p_raw_token: rawToken,
        }),
      ),
    decideCard: (cardId, rawToken, decision) =>
      unwrapRpc(
        client.rpc("rpc_decide_card", {
          p_card_id: cardId,
          p_raw_token: rawToken,
          p_decision: decision,
        }),
      ),
    claimApprovedCard: (cardId, maxTradesPerDay) =>
      unwrapRpc(
        client.rpc("rpc_claim_approved_card", {
          p_card_id: cardId,
          p_max_trades: maxTradesPerDay,
        }),
      ),
    getExecutionCards: (environment) =>
      unwrapRpc(
        client.rpc("rpc_get_execution_cards", { p_environment: environment }),
      ),
    getDashboardCards: (environment) =>
      unwrapRpc(
        client.rpc("rpc_get_dashboard_cards", { p_environment: environment }),
      ),
    getDashboardPositions: (environment) =>
      unwrapRpc(
        client.rpc("rpc_get_dashboard_positions", {
          p_environment: environment,
        }),
      ),
    syncDashboardPositions: (environment, positions) =>
      unwrapRpc(
        client.rpc("rpc_sync_dashboard_positions", {
          p_environment: environment,
          p_positions: positions,
        }),
      ),
    isSupportedTicker: (ticker, environment) =>
      unwrapRpc(
        client.rpc("rpc_is_supported_ticker", {
          p_environment: environment,
          p_ticker: ticker,
        }),
      ),
    syncSupportedTickers: (environment, tickers) =>
      unwrapRpc(
        client.rpc("rpc_sync_supported_tickers", {
          p_environment: environment,
          p_tickers: tickers,
        }),
      ),
    beginExecutionIntent: (args) =>
      unwrapRpc(client.rpc("rpc_begin_execution_intent", args)),
    updateExecutionIntent: (args) =>
      unwrapRpc(client.rpc("rpc_update_execution_intent", args)),
    getExecutionIntents: (cardId = null) =>
      unwrapRpc(client.rpc("rpc_get_execution_intents", { p_card_id: cardId })),
    failTradeCard: (cardId, reason) =>
      unwrapRpc(
        client.rpc("rpc_fail_trade_card", {
          p_card_id: cardId,
          p_reason: reason,
        }),
      ),
    recordOrder: (args) => unwrapRpc(client.rpc("rpc_record_order", args)),
    updateDayState: (args) =>
      unwrapRpc(client.rpc("rpc_update_day_state", args)),
    initializeDayState: (tradeDate, startingEquityGbp, environment) =>
      unwrapRpc(
        client.rpc("rpc_initialize_day_state", {
          p_trade_date: tradeDate,
          p_starting_equity_gbp: startingEquityGbp,
          p_environment: environment,
        }),
      ),
    updateDailyRisk: (args) =>
      unwrapRpc(client.rpc("rpc_update_daily_risk", args)),
    haltDay: (tradeDate, environment, reason) =>
      unwrapRpc(
        client.rpc("rpc_halt_day", {
          p_trade_date: tradeDate,
          p_environment: environment,
          p_reason: reason,
        }),
      ),
    getDayState: (tradeDate, environment) =>
      unwrapRpc(
        client.rpc("rpc_get_day_state_for_environment", {
          p_trade_date: tradeDate,
          p_environment: environment,
        }),
      ),
    setKillSwitch: (enabled, environment) =>
      unwrapRpc(
        client.rpc("rpc_set_kill_switch", {
          p_enabled: enabled,
          p_environment: environment,
        }),
      ),
    getKillSwitch: () => unwrapRpc(client.rpc("rpc_get_kill_switch")),
    setSafetyChecks: (enabled, environment) =>
      unwrapRpc(
        client.rpc("rpc_set_safety_checks", {
          p_enabled: enabled,
          p_environment: environment,
        }),
      ),
    getSafetyChecks: () => unwrapRpc(client.rpc("rpc_get_safety_checks")),
    purgeExpiredRecords: (args) =>
      unwrapRpc(client.rpc("rpc_purge_expired_records", args)),
    logEvent: (eventType, environment, cardId, details) =>
      unwrapRpc(
        client.rpc("rpc_log_event", {
          p_event_type: eventType,
          p_environment: environment,
          p_card_id: cardId,
          p_details: details,
        }),
      ),
    getOrders: (cardId = null, limit = 100, environment) =>
      environment === undefined
        ? unwrapRpc(
            client.rpc("rpc_get_orders", {
              p_card_id: cardId,
              p_limit: limit,
            }),
          )
        : unwrapRpc(
            client.rpc("rpc_get_orders_for_environment", {
              p_environment: environment,
              p_card_id: cardId,
              p_limit: limit,
            }),
          ),
    getAuditLog: (limit = 100, before = null, environment) =>
      environment === undefined
        ? unwrapRpc(
            client.rpc("rpc_get_audit_log", {
              p_limit: limit,
              p_before: before,
            }),
          )
        : unwrapRpc(
            client.rpc("rpc_get_audit_log_for_environment", {
              p_environment: environment,
              p_limit: limit,
              p_before: before,
            }),
          ),
  };
}

function createStopRpcMethods(client: SupabaseClient<Database>): StopRpcApi {
  return {
    createStopChangeCard: (args) =>
      unwrapRpc(client.rpc("rpc_create_stop_change_card", args)),
    getStopReplacements: (environment) =>
      unwrapRpc(
        client.rpc("rpc_get_stop_replacements", {
          p_environment: environment,
        }),
      ),
    getStopCoverage: (environment) =>
      unwrapRpc(
        client.rpc("rpc_get_stop_coverage", { p_environment: environment }),
      ),
    claimStopReplacement: (id) =>
      unwrapRpc(client.rpc("rpc_claim_stop_replacement", { p_id: id })),
    advanceStopReplacement: (id, expectedState, newState, errorMessage) =>
      unwrapRpc(
        client.rpc("rpc_advance_stop_replacement", {
          p_id: id,
          p_expected_state: expectedState,
          p_new_state: newState,
          p_error_message: errorMessage ?? null,
        }),
      ),
    finishStopReplacement: (
      id,
      expectedState,
      outcome,
      brokerOrderId,
      message,
    ) =>
      unwrapRpc(
        client.rpc("rpc_finish_stop_replacement", {
          p_id: id,
          p_expected_state: expectedState,
          p_outcome: outcome,
          p_broker_order_id: brokerOrderId ?? null,
          p_message: message ?? null,
        }),
      ),
    completeStopFollowup: (id) =>
      unwrapRpc(client.rpc("rpc_complete_stop_followup", { p_id: id })),
  };
}

function createPnlRpcMethods(client: SupabaseClient<Database>): PnlRpcApi {
  return {
    setOrderRealisedPnl: (orderId, realisedPnlGbp) =>
      unwrapRpc(
        client.rpc("rpc_set_order_realised_pnl", {
          p_order_id: orderId,
          p_realised_pnl_gbp: realisedPnlGbp,
        }),
      ),
    setCardEstimatedPnl: (cardId, estimatedPnlGbp) =>
      unwrapRpc(
        client.rpc("rpc_set_card_estimated_pnl", {
          p_card_id: cardId,
          p_estimated_pnl_gbp: estimatedPnlGbp,
        }),
      ),
  };
}

export function createWorkerRpcApi(
  supabaseUrl: string,
  serviceRoleKey: string,
): BotRpcApi & StopRpcApi & PnlRpcApi {
  const client = createClient<Database>(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: { fetch: workerRpcFetch(supabaseUrl) },
  });
  return {
    ...createRpcMethods(client),
    ...createStopRpcMethods(client),
    ...createPnlRpcMethods(client),
  };
}

export function createControlRelayWorkerApi(
  supabaseUrl: string,
  serviceRoleKey: string,
): ControlRelayWorkerApi {
  const client = createClient<Database>(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
    global: { fetch: workerRpcFetch(supabaseUrl) },
  });
  return {
    claimControlRequest: (environment, instanceId) =>
      unwrapRpc(
        client.rpc("rpc_control_relay_claim", {
          p_environment: environment,
          p_instance_id: instanceId,
        }),
      ),
    finishControlRequest: (id, response) =>
      unwrapRpc(
        client.rpc("rpc_control_relay_finish", {
          p_id: id,
          p_response: response,
        }),
      ),
  };
}

export function createBrowserRpcApi(
  supabaseUrl: string,
  anonKey: string,
): BrowserRpcApi {
  const client = createClient<Database>(supabaseUrl, anonKey);
  return {
    ...createRpcMethods(client),
    auth: client.auth,
    getWatchlistInstrumentNames: (environment) =>
      unwrapRpc(
        client.rpc("rpc_get_watchlist_instrument_names", {
          p_environment: environment,
        }),
      ),
    submitControlRequest: (environment, operation, payload) =>
      unwrapRpc(
        client.rpc("rpc_control_relay_submit", {
          p_environment: environment,
          p_operation: operation,
          p_payload: payload,
        }),
      ),
    getControlResult: (id) =>
      unwrapRpc(client.rpc("rpc_control_relay_result", { p_id: id })),
    getDailyPnlHistory: (environment, startDate, endDate) =>
      unwrapRpc(
        client.rpc("rpc_get_daily_pnl_history", {
          p_environment: environment,
          p_start_date: startDate,
          p_end_date: endDate,
        }),
      ),
  };
}
