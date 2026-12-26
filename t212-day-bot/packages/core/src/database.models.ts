import type { Database } from "./database.generated.js";

type Tables = Database["public"]["Tables"];

export type WatchlistRow = Tables["watchlist"]["Row"];
export type TradeCardRow = Tables["trade_cards"]["Row"];
export type OrderRow = Tables["orders"]["Row"];
export type DayStateRow = Tables["day_state"]["Row"];
export type ExecutionIntentRow = Tables["execution_intents"]["Row"];
export type AuditLogRow = Tables["audit_log"]["Row"];
export type PositionSnapshotRow = Tables["dashboard_positions"]["Row"];
export type SupportedTickerRow = Tables["supported_tickers"]["Row"];
export type {
  StopCoverageRow,
  StopReplacementRecord,
  StopReplacementRow,
  StopReplacementState,
} from "./database.generated.js";
