begin;

alter table public.bot_flags
  add column if not exists safety_checks_enabled boolean not null default false;

update public.bot_flags
   set safety_checks_enabled = false,
       updated_at = pg_catalog.clock_timestamp()
 where singleton;

create or replace function public.rpc_get_safety_checks()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
begin
  perform app_private.assert_worker();
  select flags.safety_checks_enabled
    into v_enabled
    from public.bot_flags as flags
   where flags.singleton;
  return coalesce(v_enabled, false);
end;
$$;

create or replace function public.rpc_set_safety_checks(
  p_enabled boolean,
  p_environment text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner_or_worker();
  if p_enabled is null then
    raise exception 'Safety-check setting is required' using errcode = '22023';
  end if;

  update public.bot_flags
     set safety_checks_enabled = p_enabled,
         updated_at = pg_catalog.clock_timestamp()
   where singleton;

  perform app_private.write_audit(
    case when p_enabled then 'safety_checks.enabled' else 'safety_checks.disabled' end,
    p_environment,
    null,
    '{}'::jsonb
  );
  return p_enabled;
end;
$$;

create or replace function public.rpc_claim_approved_card(
  p_card_id uuid,
  p_max_trades integer
)
returns setof public.trade_cards
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_safety_enabled boolean;
begin
  perform app_private.assert_worker();

  select flags.safety_checks_enabled
    into v_safety_enabled
    from public.bot_flags as flags
   where flags.singleton;
  v_safety_enabled := coalesce(v_safety_enabled, false);

  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id
   for update;
  if not found or v_card.status <> 'approved' then
    raise exception 'Trade card is not approved' using errcode = '55000';
  end if;

  if v_safety_enabled then
    if p_max_trades is null or p_max_trades < 1 then
      raise exception 'Daily trade limit must be positive' using errcode = '22023';
    end if;
  end if;

  update public.trade_cards
     set status = 'executing',
         updated_at = pg_catalog.clock_timestamp()
   where id = p_card_id
  returning * into v_card;
  perform app_private.write_audit(
    'trade_card.executing',
    v_card.environment,
    p_card_id,
    jsonb_build_object('safety_checks_enabled', v_safety_enabled)
  );
  return next v_card;
end;
$$;

create or replace function public.rpc_begin_execution_intent(
  p_card_id uuid,
  p_order_type text,
  p_ticker text,
  p_side text,
  p_quantity numeric,
  p_order_kind text,
  p_limit_price numeric,
  p_stop_price numeric
)
returns setof public.execution_intents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_intent public.execution_intents;
  v_broker_ticker text;
begin
  perform app_private.assert_worker();
  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id
   for update;
  if not found then
    raise exception 'Trade card was not found' using errcode = 'P0002';
  end if;

  v_broker_ticker := upper(btrim(p_ticker));
  if v_broker_ticker <> v_card.ticker
     and v_broker_ticker <> v_card.ticker || '_US_EQ' then
    raise exception 'Execution intent ticker or quantity is invalid'
      using errcode = '22023';
  end if;
  if pg_catalog.right(v_broker_ticker, 6) <> '_US_EQ' then
    v_broker_ticker := v_card.ticker || '_US_EQ';
  end if;
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Execution intent ticker or quantity is invalid'
      using errcode = '22023';
  end if;

  insert into public.execution_intents (
    card_id, order_type, ticker, side, quantity,
    order_kind, limit_price, stop_price, status
  )
  values (
    p_card_id, p_order_type, v_broker_ticker, p_side, p_quantity,
    p_order_kind, p_limit_price, p_stop_price, 'submitting'
  )
  returning * into v_intent;

  return next v_intent;
end;
$$;

create or replace function public.rpc_update_daily_risk(
  p_trade_date date,
  p_environment text,
  p_daily_pnl_gbp numeric,
  p_committed_risk_gbp numeric,
  p_halt boolean
)
returns setof public.day_state
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.day_state;
  v_safety_enabled boolean;
begin
  perform app_private.assert_worker();
  select coalesce(flags.safety_checks_enabled, false)
    into v_safety_enabled
    from public.bot_flags as flags
   where flags.singleton;

  update public.day_state as state
     set daily_pnl_gbp = p_daily_pnl_gbp,
         committed_risk_gbp = p_committed_risk_gbp,
         halted = case when v_safety_enabled then state.halted or p_halt else false end,
         updated_at = pg_catalog.clock_timestamp()
   where state.trade_date = p_trade_date
     and state.environment = p_environment
  returning * into v_state;
  if not found then
    raise exception 'Daily state has not been initialized' using errcode = 'P0002';
  end if;
  return next v_state;
end;
$$;

create or replace function public.rpc_halt_day(
  p_trade_date date,
  p_environment text,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_safety_enabled boolean;
begin
  perform app_private.assert_worker();
  select coalesce(flags.safety_checks_enabled, false)
    into v_safety_enabled
    from public.bot_flags as flags
   where flags.singleton;

  if v_safety_enabled then
    update public.day_state as state
       set halted = true,
           updated_at = pg_catalog.clock_timestamp()
     where state.trade_date = p_trade_date
       and state.environment = p_environment;
  else
    update public.day_state as state
       set halted = false,
           updated_at = pg_catalog.clock_timestamp()
     where state.trade_date = p_trade_date
       and state.environment = p_environment;
  end if;
  return true;
end;
$$;

revoke execute on function public.rpc_get_safety_checks() from public, anon, authenticated, service_role;
revoke execute on function public.rpc_set_safety_checks(boolean, text) from public, anon, authenticated, service_role;
grant execute on function public.rpc_get_safety_checks() to authenticated, service_role;
grant execute on function public.rpc_set_safety_checks(boolean, text) to authenticated, service_role;

commit;
