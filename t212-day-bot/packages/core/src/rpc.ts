import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type {
  AuditLogRow,
  Database,
  DayStateRow,
  Json,
  OrderRow,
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
    super(`Supabase RPC failed (${code}): ${message}`);
    this.name = "SupabaseRpcError";
  }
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
  createTradeCard(args: CreateTradeCardArgs): Promise<string>;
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
  claimApprovedCard(cardId: string): Promise<TradeCardRow[]>;
  recordOrder(
    args: Database["public"]["Functions"]["rpc_record_order"]["Args"],
  ): Promise<string>;
  updateDayState(args: UpdateDayStateArgs): Promise<DayStateRow[]>;
  getDayState(tradeDate: string): Promise<DayStateRow[]>;
  setKillSwitch(
    enabled: boolean,
    environment: TradingEnvironment,
  ): Promise<boolean>;
  getKillSwitch(): Promise<boolean>;
  logEvent(
    eventType: string,
    environment: TradingEnvironment,
    cardId: string | null,
    details: Json,
  ): Promise<string>;
  getOrders(cardId?: string | null, limit?: number): Promise<OrderRow[]>;
  getAuditLog(limit?: number, before?: string | null): Promise<AuditLogRow[]>;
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
    createTradeCard: (args) =>
      unwrapRpc(client.rpc("rpc_create_trade_card", args)),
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
    claimApprovedCard: (cardId) =>
      unwrapRpc(client.rpc("rpc_claim_approved_card", { p_card_id: cardId })),
    recordOrder: (args) => unwrapRpc(client.rpc("rpc_record_order", args)),
    updateDayState: (args) =>
      unwrapRpc(client.rpc("rpc_update_day_state", args)),
    getDayState: (tradeDate) =>
      unwrapRpc(client.rpc("rpc_get_day_state", { p_trade_date: tradeDate })),
    setKillSwitch: (enabled, environment) =>
      unwrapRpc(
        client.rpc("rpc_set_kill_switch", {
          p_enabled: enabled,
          p_environment: environment,
        }),
      ),
    getKillSwitch: () => unwrapRpc(client.rpc("rpc_get_kill_switch")),
    logEvent: (eventType, environment, cardId, details) =>
      unwrapRpc(
        client.rpc("rpc_log_event", {
          p_event_type: eventType,
          p_environment: environment,
          p_card_id: cardId,
          p_details: details,
        }),
      ),
    getOrders: (cardId = null, limit = 100) =>
      unwrapRpc(
        client.rpc("rpc_get_orders", { p_card_id: cardId, p_limit: limit }),
      ),
    getAuditLog: (limit = 100, before = null) =>
      unwrapRpc(
        client.rpc("rpc_get_audit_log", { p_limit: limit, p_before: before }),
      ),
  };
}

export function createWorkerRpcApi(
  supabaseUrl: string,
  serviceRoleKey: string,
): BotRpcApi {
  const client = createClient<Database>(supabaseUrl, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
  return createRpcMethods(client);
}

export function createBrowserRpcApi(
  supabaseUrl: string,
  anonKey: string,
): BotRpcApi & { auth: SupabaseClient<Database>["auth"] } {
  const client = createClient<Database>(supabaseUrl, anonKey);
  return {
    ...createRpcMethods(client),
    auth: client.auth,
  };
}
