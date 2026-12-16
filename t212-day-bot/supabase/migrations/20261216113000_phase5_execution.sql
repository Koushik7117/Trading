begin;

alter table public.day_state
  add column if not exists environment text not null default 'demo'
    check (environment in ('demo', 'live')),
  add column if not exists daily_pnl_gbp numeric(14, 2) not null default 0
    check (daily_pnl_gbp between -1000000000 and 1000000000),
  add column if not exists committed_risk_gbp numeric(14, 2) not null default 0
    check (committed_risk_gbp between 0 and 1000000000);

alter table public.day_state
  drop constraint if exists day_state_pkey;
alter table public.day_state
  add constraint day_state_pkey primary key (trade_date, environment);

create table public.execution_intents (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  card_id uuid not null references public.trade_cards (id),
  order_type text not null check (order_type in ('entry', 'stop', 'exit')),
  ticker text not null check (ticker ~ '^[A-Z0-9.]+_US_EQ$'),
  side text not null check (side in ('buy', 'sell')),
  quantity numeric(20, 8) not null check (quantity > 0),
  order_kind text not null check (order_kind in ('market', 'limit', 'stop')),
  limit_price numeric(20, 8) check (limit_price is null or limit_price > 0),
  stop_price numeric(20, 8) check (stop_price is null or stop_price > 0),
  status text not null check (
    status in ('submitting', 'unknown', 'submitted', 'rejected')
  ),
  broker_order_id text unique,
  error_message text,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  unique (card_id, order_type),
  check (
    (order_kind = 'market' and limit_price is null and stop_price is null)
    or (order_kind = 'limit' and limit_price is not null and stop_price is null)
    or (order_kind = 'stop' and limit_price is null and stop_price is not null)
  ),
  check (
    (status = 'submitted') = (broker_order_id is not null)
    or status = 'unknown'
  )
);

create index execution_intents_status_idx
  on public.execution_intents (status, created_at);

alter table public.execution_intents enable row level security;
revoke all on table public.execution_intents from public, anon, authenticated, service_role;

create or replace function public.rpc_expire_cards()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card record;
  v_count integer := 0;
begin
  perform app_private.assert_worker();

  for v_card in
    update public.trade_cards as card
       set status = 'expired',
           updated_at = pg_catalog.clock_timestamp()
     where card.status in ('notified', 'approved')
       and card.expires_at <= pg_catalog.clock_timestamp()
    returning card.id, card.environment
  loop
    update public.approvals
       set used_at = pg_catalog.clock_timestamp(),
           decision = 'expired'
     where card_id = v_card.id
       and used_at is null;

    perform app_private.write_audit(
      'trade_card.expired',
      v_card.environment,
      v_card.id,
      '{}'::jsonb
    );
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

create function public.rpc_claim_approved_card(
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
  v_kill_switch boolean;
  v_day_halted boolean;
  v_trade_date date;
  v_entry_count integer;
begin
  perform app_private.assert_worker();
  if p_max_trades is null or p_max_trades < 1 then
    raise exception 'Daily trade limit must be positive' using errcode = '22023';
  end if;

  v_trade_date :=
    (pg_catalog.clock_timestamp() at time zone 'America/New_York')::date;
  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id
   for update;
  if not found or v_card.status <> 'approved' then
    raise exception 'Trade card is not approved' using errcode = '55000';
  end if;
  if v_card.expires_at is null
     or v_card.expires_at <= pg_catalog.clock_timestamp() then
    update public.trade_cards
       set status = 'expired',
           updated_at = pg_catalog.clock_timestamp()
     where id = p_card_id
    returning * into v_card;
    update public.approvals
       set used_at = pg_catalog.clock_timestamp(),
           decision = 'expired'
     where card_id = p_card_id
       and used_at is null;
    perform app_private.write_audit(
      'trade_card.expired',
      v_card.environment,
      p_card_id,
      '{}'::jsonb
    );
    return next v_card;
    return;
  end if;

  select flags.kill_switch
    into v_kill_switch
    from public.bot_flags as flags
   where flags.singleton
   for update;
  if coalesce(v_kill_switch, true) then
    raise exception 'Kill switch is enabled' using errcode = '55000';
  end if;

  if v_card.side = 'buy' then
    select state.halted
      into v_day_halted
      from public.day_state as state
     where state.trade_date = v_trade_date
       and state.environment = v_card.environment
       for update;
    if not found or coalesce(v_day_halted, true) then
      raise exception 'Trading day is halted or has no initialized state'
        using errcode = '55000';
    end if;

    select pg_catalog.count(*)
      into v_entry_count
      from public.trade_cards as card
     where card.environment = v_card.environment
       and card.candidate_date = v_trade_date
       and card.side = 'buy'
       and card.status in ('executing', 'entry_filled', 'protected', 'closed');
    if v_entry_count >= p_max_trades then
      raise exception 'The daily entry-trade limit has been reached'
        using errcode = '55000';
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
    '{}'::jsonb
  );
  return next v_card;
end;
$$;

create or replace function public.rpc_update_day_state(
  p_trade_date date,
  p_starting_equity_gbp numeric,
  p_realised_pnl_gbp numeric,
  p_unrealised_pnl_gbp numeric,
  p_halted boolean,
  p_environment text
)
returns setof public.day_state
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.day_state;
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;

  insert into public.day_state (
    trade_date,
    environment,
    starting_equity_gbp,
    realised_pnl_gbp,
    unrealised_pnl_gbp,
    halted
  )
  values (
    p_trade_date,
    p_environment,
    p_starting_equity_gbp,
    p_realised_pnl_gbp,
    p_unrealised_pnl_gbp,
    p_halted
  )
  on conflict (trade_date, environment) do update
    set starting_equity_gbp = excluded.starting_equity_gbp,
        realised_pnl_gbp = excluded.realised_pnl_gbp,
        unrealised_pnl_gbp = excluded.unrealised_pnl_gbp,
        halted = public.day_state.halted or excluded.halted,
        updated_at = pg_catalog.clock_timestamp()
  returning * into v_state;

  perform app_private.write_audit(
    'day_state.updated',
    p_environment,
    null,
    pg_catalog.jsonb_build_object(
      'trade_date', p_trade_date,
      'halted', v_state.halted,
      'realised_pnl_gbp', p_realised_pnl_gbp,
      'unrealised_pnl_gbp', p_unrealised_pnl_gbp
    )
  );
  return next v_state;
end;
$$;

create function public.rpc_get_day_state_for_environment(
  p_trade_date date,
  p_environment text
)
returns setof public.day_state
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner_or_worker();
  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  return query
    select state.*
      from public.day_state as state
     where state.trade_date = p_trade_date
       and state.environment = p_environment;
end;
$$;

create function public.rpc_initialize_day_state(
  p_trade_date date,
  p_starting_equity_gbp numeric,
  p_environment text
)
returns setof public.day_state
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_state public.day_state;
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live')
     or p_starting_equity_gbp is null
     or p_starting_equity_gbp <= 0 then
    raise exception 'Invalid daily equity baseline' using errcode = '22023';
  end if;

  insert into public.day_state (
    trade_date,
    environment,
    starting_equity_gbp
  )
  values (p_trade_date, p_environment, p_starting_equity_gbp)
  on conflict (trade_date, environment) do nothing;

  select state.*
    into v_state
    from public.day_state as state
   where state.trade_date = p_trade_date
     and state.environment = p_environment;

  perform app_private.write_audit(
    'day_state.initialized',
    p_environment,
    null,
    pg_catalog.jsonb_build_object(
      'trade_date', p_trade_date,
      'starting_equity_gbp', v_state.starting_equity_gbp
    )
  );
  return next v_state;
end;
$$;

create function public.rpc_update_daily_risk(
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
begin
  perform app_private.assert_worker();
  if p_daily_pnl_gbp is null
     or p_committed_risk_gbp is null
     or p_committed_risk_gbp < 0 then
    raise exception 'Invalid daily risk values' using errcode = '22023';
  end if;

  update public.day_state as state
     set daily_pnl_gbp = p_daily_pnl_gbp,
         committed_risk_gbp = p_committed_risk_gbp,
         halted = state.halted or p_halt,
         updated_at = pg_catalog.clock_timestamp()
   where state.trade_date = p_trade_date
     and state.environment = p_environment
  returning * into v_state;

  if not found then
    raise exception 'Daily state has not been initialized' using errcode = 'P0002';
  end if;

  perform app_private.write_audit(
    'day_state.risk_updated',
    p_environment,
    null,
    pg_catalog.jsonb_build_object(
      'trade_date', p_trade_date,
      'daily_pnl_gbp', p_daily_pnl_gbp,
      'committed_risk_gbp', p_committed_risk_gbp,
      'halted', v_state.halted
    )
  );
  return next v_state;
end;
$$;

create function public.rpc_halt_day(
  p_trade_date date,
  p_environment text,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  update public.day_state as state
     set halted = true,
         updated_at = pg_catalog.clock_timestamp()
   where state.trade_date = p_trade_date
     and state.environment = p_environment;
  if not found then
    raise exception 'Daily state has not been initialized' using errcode = 'P0002';
  end if;

  perform app_private.write_audit(
    'day_state.halted',
    p_environment,
    null,
    pg_catalog.jsonb_build_object('trade_date', p_trade_date, 'reason', p_reason)
  );
  return true;
end;
$$;

create function public.rpc_get_execution_cards(p_environment text)
returns setof public.trade_cards
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  return query
    select card.*
      from public.trade_cards as card
     where card.environment = p_environment
       and card.status in ('approved', 'executing', 'entry_filled', 'protected')
       and (
         card.status <> 'approved'
         or card.expires_at > pg_catalog.clock_timestamp()
       )
     order by card.created_at;
end;
$$;

create function public.rpc_begin_execution_intent(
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

  if p_order_type = 'entry' then
    if v_card.status <> 'executing'
       or p_side <> v_card.side
       or p_quantity <> v_card.quantity
       or p_order_kind <> v_card.entry_type
       or p_limit_price is distinct from v_card.limit_price then
      raise exception 'Entry intent does not match the claimed card'
        using errcode = '55000';
    end if;
  elsif p_order_type = 'stop' then
    if v_card.status not in ('entry_filled', 'protected')
       or p_side <> 'sell'
       or p_quantity > v_card.quantity
       or p_order_kind <> 'stop'
       or p_stop_price is distinct from v_card.stop_price then
      raise exception 'Protective-stop intent does not match the filled card'
        using errcode = '55000';
    end if;
  elsif p_order_type = 'exit' then
    if v_card.status <> 'executing'
       or v_card.side <> 'sell'
       or p_side <> 'sell'
       or p_quantity > v_card.quantity
       or p_order_kind <> v_card.entry_type then
      raise exception 'Exit intent does not match the claimed card'
        using errcode = '55000';
    end if;
  else
    raise exception 'Unknown execution order type' using errcode = '22023';
  end if;

  if p_ticker <> v_card.ticker or p_quantity is null or p_quantity <= 0 then
    raise exception 'Execution intent ticker or quantity is invalid'
      using errcode = '22023';
  end if;

  insert into public.execution_intents (
    card_id,
    order_type,
    ticker,
    side,
    quantity,
    order_kind,
    limit_price,
    stop_price,
    status
  )
  values (
    p_card_id,
    p_order_type,
    p_ticker,
    p_side,
    p_quantity,
    p_order_kind,
    p_limit_price,
    p_stop_price,
    'submitting'
  )
  returning * into v_intent;

  perform app_private.write_audit(
    'execution.intent_created',
    v_card.environment,
    p_card_id,
    pg_catalog.jsonb_build_object(
      'order_type', p_order_type,
      'ticker', p_ticker,
      'side', p_side,
      'quantity', p_quantity,
      'order_kind', p_order_kind
    )
  );
  return next v_intent;
end;
$$;

create function public.rpc_update_execution_intent(
  p_intent_id uuid,
  p_status text,
  p_broker_order_id text,
  p_error_message text
)
returns setof public.execution_intents
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_intent public.execution_intents;
  v_environment text;
begin
  perform app_private.assert_worker();
  if p_status not in ('unknown', 'submitted', 'rejected') then
    raise exception 'Unknown execution-intent status' using errcode = '22023';
  end if;
  if p_status = 'submitted'
     and (p_broker_order_id is null or p_broker_order_id = '') then
    raise exception 'Submitted intent requires a broker order id'
      using errcode = '22023';
  end if;

  select intent.*
    into v_intent
    from public.execution_intents as intent
   where intent.id = p_intent_id
   for update;
  if not found then
    raise exception 'Execution intent was not found' using errcode = 'P0002';
  end if;

  if v_intent.status = 'submitted' then
    if p_status <> 'submitted'
       or v_intent.broker_order_id <> p_broker_order_id then
      raise exception 'Submitted execution intent cannot be changed'
        using errcode = '55000';
    end if;
    return next v_intent;
    return;
  end if;
  if v_intent.status = 'rejected' then
    if p_status <> 'rejected' then
      raise exception 'Rejected execution intent cannot be changed'
        using errcode = '55000';
    end if;
    return next v_intent;
    return;
  end if;

  update public.execution_intents
     set status = p_status,
         broker_order_id = case when p_status = 'submitted' then p_broker_order_id else null end,
         error_message = case
           when p_error_message is null then null
           else pg_catalog.left(p_error_message, 500)
         end,
         updated_at = pg_catalog.clock_timestamp()
   where id = p_intent_id
  returning * into v_intent;

  select card.environment
    into v_environment
    from public.trade_cards as card
   where card.id = v_intent.card_id;
  perform app_private.write_audit(
    'execution.intent_' || p_status,
    v_environment,
    v_intent.card_id,
    pg_catalog.jsonb_build_object(
      'order_type', v_intent.order_type,
      'broker_order_id', v_intent.broker_order_id,
      'reason', v_intent.error_message
    )
  );
  return next v_intent;
end;
$$;

create function public.rpc_get_execution_intents(p_card_id uuid default null)
returns setof public.execution_intents
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  return query
    select intent.*
      from public.execution_intents as intent
     where p_card_id is null or intent.card_id = p_card_id
     order by intent.created_at;
end;
$$;

create function public.rpc_get_orders_for_environment(
  p_environment text,
  p_card_id uuid default null,
  p_limit integer default 100
)
returns setof public.orders
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception 'Order limit must be between 1 and 500';
  end if;

  return query
    select order_row.*
      from public.orders as order_row
      join public.trade_cards as card
        on card.id = order_row.card_id
     where card.environment = p_environment
       and (p_card_id is null or order_row.card_id = p_card_id)
     order by order_row.created_at desc
     limit p_limit;
end;
$$;

create function public.rpc_fail_trade_card(p_card_id uuid, p_reason text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
begin
  perform app_private.assert_worker();
  update public.trade_cards
     set status = 'failed',
         updated_at = pg_catalog.clock_timestamp()
   where id = p_card_id
     and status in ('approved', 'executing')
  returning * into v_card;
  if not found then
    return false;
  end if;
  perform app_private.write_audit(
    'trade_card.execution_failed',
    v_card.environment,
    p_card_id,
    pg_catalog.jsonb_build_object('reason', pg_catalog.left(p_reason, 500))
  );
  return true;
end;
$$;

create or replace function public.rpc_record_order(
  p_card_id uuid,
  p_broker_order_id text,
  p_order_type text,
  p_status text,
  p_side text,
  p_quantity numeric,
  p_fill_price numeric default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_order public.orders;
  v_new_status text;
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

  if p_status is null or p_status not in ('pending', 'filled', 'cancelled', 'rejected') then
    raise exception 'Unknown order status' using errcode = '22023';
  end if;
  if p_quantity is null or p_quantity <= 0 then
    raise exception 'Order quantity must be positive' using errcode = '22023';
  end if;
  if (p_status = 'filled') <> (p_fill_price is not null) then
    raise exception 'A fill price is required only for filled orders';
  end if;

  select order_row.*
    into v_order
    from public.orders as order_row
   where order_row.card_id = p_card_id
     and order_row.order_type = p_order_type
   for update;

  if found then
    if v_order.broker_order_id <> p_broker_order_id
       or v_order.side <> p_side
       or (
         v_order.quantity <> p_quantity
         and not (
           v_order.status = 'pending'
           and p_status = 'filled'
           and p_quantity < v_order.quantity
         )
       ) then
      raise exception 'Order conflicts with the existing order ledger entry'
        using errcode = '23505';
    end if;
    if v_order.status = p_status
       and v_order.quantity = p_quantity
       and v_order.fill_price is not distinct from p_fill_price then
      return v_order.id;
    end if;
  end if;

  if p_order_type = 'entry' then
    if v_card.status <> 'executing'
       or p_side <> v_card.side
       or p_quantity > v_card.quantity
       or (p_status = 'pending' and p_quantity <> v_card.quantity) then
      raise exception 'Entry order does not match the executing card'
        using errcode = '55000';
    end if;
  elsif p_order_type = 'stop' then
    if v_card.status not in ('entry_filled', 'protected')
       or p_side <> 'sell'
       or p_quantity > v_card.quantity then
      raise exception 'Stop order does not match the filled position'
        using errcode = '55000';
    end if;
  elsif p_order_type in ('target', 'exit') then
    if v_card.status <> 'executing'
       or p_side <> 'sell'
       or p_quantity > v_card.quantity then
      raise exception 'Exit order does not match the executing card'
        using errcode = '55000';
    end if;
  else
    raise exception 'Unknown order type' using errcode = '22023';
  end if;

  if found then
    if v_order.status <> 'pending' then
      raise exception 'A terminal order cannot transition again' using errcode = '55000';
    end if;

    update public.orders
       set status = p_status,
           quantity = p_quantity,
           fill_price = p_fill_price,
           filled_at = case
             when p_status = 'filled' then pg_catalog.clock_timestamp()
             else null
           end,
           updated_at = pg_catalog.clock_timestamp()
     where id = v_order.id
    returning * into v_order;
  else
    insert into public.orders (
      card_id,
      broker_order_id,
      order_type,
      status,
      side,
      quantity,
      fill_price,
      filled_at
    )
    values (
      p_card_id,
      p_broker_order_id,
      p_order_type,
      p_status,
      p_side,
      p_quantity,
      p_fill_price,
      case when p_status = 'filled' then pg_catalog.clock_timestamp() else null end
    )
    returning * into v_order;
  end if;

  v_new_status := case
    when p_order_type = 'entry' and p_status = 'filled' then 'entry_filled'
    when p_order_type = 'entry' and p_status in ('cancelled', 'rejected') then 'failed'
    when p_order_type = 'stop' and p_status = 'pending' then 'protected'
    when p_order_type = 'stop' and p_status = 'filled' then 'closed'
    when p_order_type = 'stop' and p_status in ('cancelled', 'rejected') then 'failed'
    when p_order_type in ('target', 'exit') and p_status = 'filled' then 'closed'
    when p_order_type in ('target', 'exit') and p_status in ('cancelled', 'rejected') then 'failed'
    else v_card.status
  end;

  if v_new_status <> v_card.status then
    update public.trade_cards
       set status = v_new_status,
           updated_at = pg_catalog.clock_timestamp()
     where id = p_card_id;
  end if;

  perform app_private.write_audit(
    'order.' || p_order_type || '.' || p_status,
    v_card.environment,
    p_card_id,
    pg_catalog.jsonb_build_object(
      'broker_order_id', p_broker_order_id,
      'quantity', p_quantity,
      'fill_price', p_fill_price
    )
  );
  return v_order.id;
end;
$$;

revoke execute on function public.rpc_get_day_state_for_environment(date, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_claim_approved_card(uuid)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_initialize_day_state(date, numeric, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_update_daily_risk(date, text, numeric, numeric, boolean)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_halt_day(date, text, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_execution_cards(text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_begin_execution_intent(
  uuid, text, text, text, numeric, text, numeric, numeric
) from public, anon, authenticated, service_role;
revoke execute on function public.rpc_update_execution_intent(uuid, text, text, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_execution_intents(uuid)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_orders_for_environment(text, uuid, integer)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_fail_trade_card(uuid, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_day_state(date)
  from public, anon, authenticated, service_role;

grant execute on function public.rpc_get_day_state_for_environment(date, text)
  to service_role;
grant execute on function public.rpc_claim_approved_card(uuid, integer)
  to service_role;
grant execute on function public.rpc_initialize_day_state(date, numeric, text)
  to service_role;
grant execute on function public.rpc_update_daily_risk(date, text, numeric, numeric, boolean)
  to service_role;
grant execute on function public.rpc_halt_day(date, text, text)
  to service_role;
grant execute on function public.rpc_get_execution_cards(text)
  to service_role;
grant execute on function public.rpc_begin_execution_intent(
  uuid, text, text, text, numeric, text, numeric, numeric
) to service_role;
grant execute on function public.rpc_update_execution_intent(uuid, text, text, text)
  to service_role;
grant execute on function public.rpc_get_execution_intents(uuid)
  to service_role;
grant execute on function public.rpc_get_orders_for_environment(text, uuid, integer)
  to service_role;
grant execute on function public.rpc_fail_trade_card(uuid, text)
  to service_role;

commit;
