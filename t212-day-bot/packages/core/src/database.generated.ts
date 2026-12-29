// Checked-in schema contract; refresh from the local Supabase schema with the CLI.
export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[];

export type WatchlistRow = {
  ticker: string;
  enabled: boolean;
  created_at: string;
  updated_at: string;
};

export type TradeCardRow = {
  id: string;
  ticker: string;
  instrument_name?: string | null;
  side: string;
  quantity: number;
  reference_price: number;
  entry_type: string;
  limit_price: number | null;
  stop_price: number | null;
  target_price: number | null;
  max_loss_gbp: number;
  setup_name: string;
  candidate_source: "watchlist" | "market_mover";
  mover_data: Json | null;
  time_machine_odds: number | null;
  headlines: Json;
  environment: string;
  expires_at: string | null;
  fingerprint: string;
  status: string;
  candidate_date: string;
  created_at: string;
  updated_at: string;
  card_kind?: "order" | "stop_replace";
  previous_stop_price?: number | null;
  estimated_pnl_gbp?: number | null;
  stop_change?: Json | null;
};

export type StopReplacementState =
  | "proposed"
  | "claimed"
  | "cancelling"
  | "cancelled"
  | "submitting_new"
  | "submitting_restore"
  | "completed"
  | "restored"
  | "aborted"
  | "stop_filled"
  | "unprotected";

export type StopReplacementRecord = {
  id: string;
  card_id: string;
  parent_card_id: string;
  environment: string;
  ticker: string;
  quantity: number;
  old_stop_price: number;
  new_stop_price: number;
  old_broker_order_id: string;
  new_broker_order_id: string | null;
  restore_broker_order_id: string | null;
  state: StopReplacementState;
  error_message: string | null;
  followup_done: boolean;
  created_at: string;
  updated_at: string;
};

export type StopReplacementRow = StopReplacementRecord & {
  card_status: string;
  card_expires_at: string | null;
  card_fingerprint: string;
  target_price: number | null;
};

export type StopCoverageRow = {
  ticker: string;
  quantity: number;
  stop_price: number;
};

export type OrderRow = {
  id: string;
  card_id: string;
  broker_order_id: string;
  order_type: string;
  status: string;
  side: string;
  quantity: number;
  fill_price: number | null;
  created_at: string;
  updated_at: string;
  filled_at: string | null;
  // Absent until the sell P&L migration is applied.
  realised_pnl_gbp?: number | null;
};

export type DayStateRow = {
  trade_date: string;
  environment: string;
  starting_equity_gbp: number;
  realised_pnl_gbp: number;
  unrealised_pnl_gbp: number;
  daily_pnl_gbp: number;
  committed_risk_gbp: number;
  halted: boolean;
  updated_at: string;
};

export type ExecutionIntentRow = {
  id: string;
  card_id: string;
  order_type: string;
  ticker: string;
  side: string;
  quantity: number;
  order_kind: string;
  limit_price: number | null;
  stop_price: number | null;
  status: string;
  broker_order_id: string | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
};

export type AuditLogRow = {
  id: string;
  occurred_at: string;
  environment: string;
  card_id: string | null;
  event_type: string;
  details: Json;
  actor_email: string | null;
};

export type PositionSnapshotRow = {
  environment: string;
  ticker: string;
  instrument_ticker: string;
  quantity: number;
  quantity_available: number;
  current_price: number;
  average_price: number;
  unrealized_pnl: number;
  currency: string;
  as_of: string;
  gbp_usd: number | null;
};

export type SupportedTickerRow = {
  environment: string;
  ticker: string;
  instrument_ticker: string;
  instrument_name?: string | null;
  updated_at: string;
};

export type Database = {
  public: {
    Tables: {
      watchlist: {
        Row: WatchlistRow;
        Insert: {
          ticker: string;
          enabled?: boolean;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<WatchlistRow>;
        Relationships: [];
      };
      trade_cards: {
        Row: TradeCardRow;
        Insert: {
          id?: string;
          ticker: string;
          instrument_name?: string | null;
          side: string;
          quantity: number;
          reference_price: number;
          entry_type: string;
          limit_price?: number | null;
          stop_price?: number | null;
          target_price?: number | null;
          max_loss_gbp: number;
          setup_name: string;
          candidate_source?: "watchlist" | "market_mover";
          mover_data?: Json | null;
          time_machine_odds?: number | null;
          headlines?: Json;
          environment: string;
          expires_at?: string | null;
          fingerprint: string;
          status?: string;
          candidate_date?: string;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<TradeCardRow>;
        Relationships: [];
      };
      approvals: {
        Row: {
          id: string;
          card_id: string;
          token_hash: string;
          expires_at: string;
          used_at: string | null;
          decision: string | null;
          created_at: string;
        };
        Insert: {
          id?: string;
          card_id: string;
          token_hash: string;
          expires_at: string;
          used_at?: string | null;
          decision?: string | null;
          created_at?: string;
        };
        Update: {
          id?: string;
          card_id?: string;
          token_hash?: string;
          expires_at?: string;
          used_at?: string | null;
          decision?: string | null;
          created_at?: string;
        };
        Relationships: [];
      };
      orders: {
        Row: OrderRow;
        Insert: {
          id?: string;
          card_id: string;
          broker_order_id: string;
          order_type: string;
          status: string;
          side: string;
          quantity: number;
          fill_price?: number | null;
          created_at?: string;
          updated_at?: string;
          filled_at?: string | null;
        };
        Update: Partial<OrderRow>;
        Relationships: [];
      };
      day_state: {
        Row: DayStateRow;
        Insert: {
          trade_date: string;
          environment?: string;
          starting_equity_gbp: number;
          realised_pnl_gbp?: number;
          unrealised_pnl_gbp?: number;
          daily_pnl_gbp?: number;
          committed_risk_gbp?: number;
          halted?: boolean;
          updated_at?: string;
        };
        Update: Partial<DayStateRow>;
        Relationships: [];
      };
      execution_intents: {
        Row: ExecutionIntentRow;
        Insert: {
          id?: string;
          card_id: string;
          order_type: string;
          ticker: string;
          side: string;
          quantity: number;
          order_kind: string;
          limit_price?: number | null;
          stop_price?: number | null;
          status: string;
          broker_order_id?: string | null;
          error_message?: string | null;
          created_at?: string;
          updated_at?: string;
        };
        Update: Partial<ExecutionIntentRow>;
        Relationships: [];
      };
      bot_flags: {
        Row: {
          singleton: boolean;
          kill_switch: boolean;
          safety_checks_enabled: boolean;
          owner_email: string | null;
          updated_at: string;
        };
        Insert: {
          singleton?: boolean;
          kill_switch?: boolean;
          safety_checks_enabled?: boolean;
          owner_email?: string | null;
          updated_at?: string;
        };
        Update: {
          singleton?: boolean;
          kill_switch?: boolean;
          safety_checks_enabled?: boolean;
          owner_email?: string | null;
          updated_at?: string;
        };
        Relationships: [];
      };
      audit_log: {
        Row: AuditLogRow;
        Insert: {
          id?: string;
          occurred_at?: string;
          environment: string;
          card_id?: string | null;
          event_type: string;
          details?: Json;
          actor_email?: string | null;
        };
        Update: Partial<AuditLogRow>;
        Relationships: [];
      };
      dashboard_positions: {
        Row: PositionSnapshotRow;
        Insert: PositionSnapshotRow;
        Update: Partial<PositionSnapshotRow>;
        Relationships: [];
      };
      supported_tickers: {
        Row: SupportedTickerRow;
        Insert: SupportedTickerRow;
        Update: Partial<SupportedTickerRow>;
        Relationships: [];
      };
    };
    Views: { [_ in never]: never };
    Functions: {
      rpc_control_relay_submit: {
        Args: { p_environment: string; p_operation: string; p_payload: Json };
        Returns: string;
      };
      rpc_control_relay_result: {
        Args: { p_id: string };
        Returns: Json;
      };
      rpc_control_relay_claim: {
        Args: { p_environment: string; p_instance_id: string };
        Returns: Json;
      };
      rpc_control_relay_finish: {
        Args: { p_id: string; p_response: Json };
        Returns: boolean;
      };
      rpc_configure_owner_email: {
        Args: { p_owner_email: string; p_environment: string };
        Returns: boolean;
      };
      rpc_get_watchlist: {
        Args: Record<never, never>;
        Returns: WatchlistRow[];
      };
      rpc_set_watchlist_ticker: {
        Args: { p_ticker: string; p_enabled: boolean; p_environment: string };
        Returns: WatchlistRow;
      };
      rpc_create_trade_card: {
        Args: {
          p_ticker: string;
          p_side: string;
          p_quantity: number;
          p_reference_price: number;
          p_entry_type: string;
          p_limit_price: number | null;
          p_stop_price: number | null;
          p_target_price: number | null;
          p_max_loss_gbp: number;
          p_setup_name: string;
          p_environment: string;
          p_fingerprint: string;
          p_time_machine_odds?: number | null;
          p_headlines?: Json;
        };
        Returns: string;
      };
      rpc_create_mover_trade_card: {
        Args: Database["public"]["Functions"]["rpc_create_trade_card"]["Args"] & {
          p_mover_data: Json;
        };
        Returns: string;
      };
      rpc_mark_trade_card_notified: {
        Args: {
          p_card_id: string;
          p_raw_token: string;
          p_expiry_minutes: number;
        };
        Returns: TradeCardRow[];
      };
      rpc_expire_cards: {
        Args: Record<never, never>;
        Returns: number;
      };
      rpc_get_card_for_approval: {
        Args: { p_card_id: string; p_raw_token: string };
        Returns: TradeCardRow[];
      };
      rpc_decide_card: {
        Args: {
          p_card_id: string;
          p_raw_token: string;
          p_decision: string;
        };
        Returns: TradeCardRow[];
      };
      rpc_claim_approved_card: {
        Args: { p_card_id: string; p_max_trades: number };
        Returns: TradeCardRow[];
      };
      rpc_record_order: {
        Args: {
          p_card_id: string;
          p_broker_order_id: string;
          p_order_type: string;
          p_status: string;
          p_side: string;
          p_quantity: number;
          p_fill_price?: number | null;
        };
        Returns: string;
      };
      rpc_set_order_realised_pnl: {
        Args: { p_order_id: string; p_realised_pnl_gbp: number };
        Returns: boolean;
      };
      rpc_set_card_estimated_pnl: {
        Args: { p_card_id: string; p_estimated_pnl_gbp: number };
        Returns: boolean;
      };
      rpc_update_day_state: {
        Args: {
          p_trade_date: string;
          p_starting_equity_gbp: number;
          p_realised_pnl_gbp: number;
          p_unrealised_pnl_gbp: number;
          p_halted: boolean;
          p_environment: string;
        };
        Returns: DayStateRow[];
      };
      rpc_get_day_state: {
        Args: { p_trade_date: string };
        Returns: DayStateRow[];
      };
      rpc_get_day_state_for_environment: {
        Args: { p_trade_date: string; p_environment: string };
        Returns: DayStateRow[];
      };
      rpc_get_daily_pnl_history: {
        Args: {
          p_environment: string;
          p_start_date: string;
          p_end_date: string;
        };
        Returns: Pick<DayStateRow, "trade_date" | "daily_pnl_gbp">[];
      };
      rpc_initialize_day_state: {
        Args: {
          p_trade_date: string;
          p_starting_equity_gbp: number;
          p_environment: string;
        };
        Returns: DayStateRow[];
      };
      rpc_update_daily_risk: {
        Args: {
          p_trade_date: string;
          p_environment: string;
          p_daily_pnl_gbp: number;
          p_committed_risk_gbp: number;
          p_halt: boolean;
        };
        Returns: DayStateRow[];
      };
      rpc_halt_day: {
        Args: {
          p_trade_date: string;
          p_environment: string;
          p_reason: string;
        };
        Returns: boolean;
      };
      rpc_get_execution_cards: {
        Args: { p_environment: string };
        Returns: TradeCardRow[];
      };
      rpc_begin_execution_intent: {
        Args: {
          p_card_id: string;
          p_order_type: string;
          p_ticker: string;
          p_side: string;
          p_quantity: number;
          p_order_kind: string;
          p_limit_price: number | null;
          p_stop_price: number | null;
        };
        Returns: ExecutionIntentRow[];
      };
      rpc_update_execution_intent: {
        Args: {
          p_intent_id: string;
          p_status: string;
          p_broker_order_id: string | null;
          p_error_message: string | null;
        };
        Returns: ExecutionIntentRow[];
      };
      rpc_get_execution_intents: {
        Args: { p_card_id?: string | null };
        Returns: ExecutionIntentRow[];
      };
      rpc_fail_trade_card: {
        Args: { p_card_id: string; p_reason: string };
        Returns: boolean;
      };
      rpc_set_kill_switch: {
        Args: { p_enabled: boolean; p_environment: string };
        Returns: boolean;
      };
      rpc_get_kill_switch: {
        Args: Record<never, never>;
        Returns: boolean;
      };
      rpc_set_safety_checks: {
        Args: { p_enabled: boolean; p_environment: string };
        Returns: boolean;
      };
      rpc_get_safety_checks: {
        Args: Record<never, never>;
        Returns: boolean;
      };
      rpc_purge_expired_records: {
        Args: {
          p_environment: string;
          p_audit_log_days: number | null;
          p_approvals_days: number | null;
          p_execution_intents_days: number | null;
          p_expired_cards_days: number | null;
        };
        Returns: Json;
      };
      rpc_log_event: {
        Args: {
          p_event_type: string;
          p_environment: string;
          p_card_id: string | null;
          p_details: Json;
        };
        Returns: string;
      };
      rpc_get_orders: {
        Args: { p_card_id?: string | null; p_limit?: number };
        Returns: OrderRow[];
      };
      rpc_get_orders_for_environment: {
        Args: {
          p_environment: string;
          p_card_id?: string | null;
          p_limit?: number;
        };
        Returns: OrderRow[];
      };
      rpc_get_audit_log: {
        Args: { p_limit?: number; p_before?: string | null };
        Returns: AuditLogRow[];
      };
      rpc_get_audit_log_for_environment: {
        Args: {
          p_environment: string;
          p_limit?: number;
          p_before?: string | null;
        };
        Returns: AuditLogRow[];
      };
      rpc_get_dashboard_cards: {
        Args: { p_environment: string };
        Returns: TradeCardRow[];
      };
      rpc_get_dashboard_positions: {
        Args: { p_environment: string };
        Returns: PositionSnapshotRow[];
      };
      rpc_sync_dashboard_positions: {
        Args: { p_environment: string; p_positions: Json };
        Returns: boolean;
      };
      rpc_is_supported_ticker: {
        Args: { p_environment: string; p_ticker: string };
        Returns: boolean;
      };
      rpc_sync_supported_tickers: {
        Args: { p_environment: string; p_tickers: Json };
        Returns: boolean;
      };
      rpc_get_watchlist_instrument_names: {
        Args: { p_environment: string };
        Returns: { ticker: string; instrument_name: string | null }[];
      };
      rpc_create_stop_change_card: {
        Args: {
          p_environment: string;
          p_parent_card_id: string;
          p_quantity: number;
          p_reference_price: number;
          p_old_stop_price: number;
          p_new_stop_price: number;
          p_old_broker_order_id: string;
          p_setup_name: string;
          p_fingerprint: string;
          p_stop_change: Json;
        };
        Returns: string[];
      };
      rpc_get_stop_replacements: {
        Args: { p_environment: string };
        Returns: StopReplacementRow[];
      };
      rpc_get_stop_coverage: {
        Args: { p_environment: string };
        Returns: StopCoverageRow[];
      };
      rpc_claim_stop_replacement: {
        Args: { p_id: string };
        Returns: StopReplacementRecord[];
      };
      rpc_advance_stop_replacement: {
        Args: {
          p_id: string;
          p_expected_state: StopReplacementState;
          p_new_state: StopReplacementState;
          p_error_message?: string | null;
        };
        Returns: StopReplacementRecord[];
      };
      rpc_finish_stop_replacement: {
        Args: {
          p_id: string;
          p_expected_state: StopReplacementState;
          p_outcome: StopReplacementState;
          p_broker_order_id?: string | null;
          p_message?: string | null;
        };
        Returns: StopReplacementRecord[];
      };
      rpc_complete_stop_followup: {
        Args: { p_id: string };
        Returns: boolean;
      };
    };
    Enums: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
  };
};
