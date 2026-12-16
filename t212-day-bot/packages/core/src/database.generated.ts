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
  side: string;
  quantity: number;
  reference_price: number;
  entry_type: string;
  limit_price: number | null;
  stop_price: number | null;
  target_price: number | null;
  max_loss_gbp: number;
  setup_name: string;
  time_machine_odds: number | null;
  headlines: Json;
  environment: string;
  expires_at: string | null;
  fingerprint: string;
  status: string;
  candidate_date: string;
  created_at: string;
  updated_at: string;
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
          side: string;
          quantity: number;
          reference_price: number;
          entry_type: string;
          limit_price?: number | null;
          stop_price?: number | null;
          target_price?: number | null;
          max_loss_gbp: number;
          setup_name: string;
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
          owner_email: string | null;
          updated_at: string;
        };
        Insert: {
          singleton?: boolean;
          kill_switch?: boolean;
          owner_email?: string | null;
          updated_at?: string;
        };
        Update: {
          singleton?: boolean;
          kill_switch?: boolean;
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
    };
    Views: { [_ in never]: never };
    Functions: {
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
    };
    Enums: { [_ in never]: never };
    CompositeTypes: { [_ in never]: never };
  };
};
