begin;

create table public.dashboard_positions (
  environment text not null check (environment in ('demo', 'live')),
  ticker text not null check (ticker ~ '^[A-Z][A-Z0-9._-]{0,31}$'),
  instrument_ticker text not null check (
    instrument_ticker ~ '^[A-Z0-9._-]{1,40}$'
  ),
  quantity numeric(20, 8) not null check (quantity > 0),
  quantity_available numeric(20, 8) not null check (quantity_available >= 0),
  current_price numeric(20, 8) not null check (current_price > 0),
  average_price numeric(20, 8) not null check (average_price >= 0),
  unrealized_pnl numeric(20, 8) not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  as_of timestamptz not null,
  primary key (environment, ticker)
);

create table public.supported_tickers (
  environment text not null check (environment in ('demo', 'live')),
  ticker text not null check (ticker ~ '^[A-Z][A-Z0-9.]{0,9}$'),
  instrument_ticker text not null check (
    instrument_ticker ~ '^[A-Z0-9.]{1,30}_US_EQ$'
  ),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  primary key (environment, ticker),
  unique (environment, instrument_ticker),
  check (instrument_ticker = ticker || '_US_EQ')
);

alter table public.dashboard_positions enable row level security;
alter table public.supported_tickers enable row level security;
revoke all on table public.dashboard_positions, public.supported_tickers
  from public, anon, authenticated, service_role;

create or replace function public.rpc_set_watchlist_ticker(
  p_ticker text,
  p_enabled boolean,
  p_environment text
)
returns public.watchlist
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item public.watchlist;
begin
  perform app_private.assert_owner_or_worker();
  p_ticker := pg_catalog.upper(pg_catalog.btrim(p_ticker));

  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  if p_enabled and not exists (
    select 1
      from public.supported_tickers as supported
     where supported.environment = p_environment
       and supported.ticker = p_ticker
       and supported.instrument_ticker = p_ticker || '_US_EQ'
  ) then
    raise exception 'Ticker is not a supported US equity in this environment'
      using errcode = '22023';
  end if;

  insert into public.watchlist (ticker, enabled)
  values (p_ticker, p_enabled)
  on conflict (ticker) do update
    set enabled = excluded.enabled,
        updated_at = pg_catalog.clock_timestamp()
  returning * into v_item;

  perform app_private.write_audit(
    'watchlist.updated',
    p_environment,
    null,
    pg_catalog.jsonb_build_object('ticker', p_ticker, 'enabled', p_enabled)
  );
  return v_item;
end;
$$;

create function public.rpc_sync_supported_tickers(
  p_environment text,
  p_tickers jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live')
     or pg_catalog.jsonb_typeof(p_tickers) is distinct from 'array' then
    raise exception 'Invalid supported ticker snapshot' using errcode = '22023';
  end if;
  if exists (
    select 1
      from pg_catalog.jsonb_to_recordset(p_tickers)
        as item(symbol text, ticker text)
     where item.symbol is null
        or item.ticker is null
        or pg_catalog.upper(pg_catalog.btrim(item.symbol))
             !~ '^[A-Z][A-Z0-9.]{0,9}$'
        or pg_catalog.upper(pg_catalog.btrim(item.ticker))
             <> pg_catalog.upper(pg_catalog.btrim(item.symbol)) || '_US_EQ'
  ) then
    raise exception 'Instrument snapshot contains a non-US or invalid ticker'
      using errcode = '22023';
  end if;

  delete from public.supported_tickers as supported
   where supported.environment = p_environment
     and not exists (
       select 1
         from pg_catalog.jsonb_to_recordset(p_tickers)
           as item(symbol text, ticker text)
        where supported.ticker = pg_catalog.upper(pg_catalog.btrim(item.symbol))
     );

  insert into public.supported_tickers (
    environment,
    ticker,
    instrument_ticker,
    updated_at
  )
  select distinct
         p_environment,
         pg_catalog.upper(pg_catalog.btrim(item.symbol)),
         pg_catalog.upper(pg_catalog.btrim(item.ticker)),
         pg_catalog.clock_timestamp()
    from pg_catalog.jsonb_to_recordset(p_tickers)
      as item(symbol text, ticker text)
  on conflict (environment, ticker) do update
    set instrument_ticker = excluded.instrument_ticker,
        updated_at = excluded.updated_at;
  return true;
end;
$$;

create function public.rpc_is_supported_ticker(
  p_ticker text,
  p_environment text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ticker text := pg_catalog.upper(pg_catalog.btrim(p_ticker));
begin
  perform app_private.assert_owner_or_worker();
  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  return exists (
    select 1
      from public.supported_tickers as supported
     where supported.environment = p_environment
       and supported.ticker = v_ticker
       and supported.instrument_ticker = v_ticker || '_US_EQ'
  );
end;
$$;

create function public.rpc_sync_dashboard_positions(
  p_environment text,
  p_positions jsonb
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live')
     or pg_catalog.jsonb_typeof(p_positions) is distinct from 'array' then
    raise exception 'Invalid dashboard position snapshot' using errcode = '22023';
  end if;
  if exists (
    select 1
      from pg_catalog.jsonb_to_recordset(p_positions) as position (
        ticker text,
        instrument_ticker text,
        quantity numeric,
        quantity_available numeric,
        current_price numeric,
        average_price numeric,
        unrealized_pnl numeric,
        currency text
      )
     where position.ticker is null
        or position.instrument_ticker is null
        or position.quantity is null
        or position.quantity <= 0
        or position.quantity_available is null
        or position.quantity_available < 0
        or position.current_price is null
        or position.current_price <= 0
        or position.average_price is null
        or position.average_price < 0
        or position.unrealized_pnl is null
        or position.currency is null
  ) then
    raise exception 'Position snapshot contains invalid values'
      using errcode = '22023';
  end if;

  delete from public.dashboard_positions as current_position
   where current_position.environment = p_environment
     and not exists (
       select 1
         from pg_catalog.jsonb_to_recordset(p_positions) as position (
           ticker text,
           instrument_ticker text,
           quantity numeric,
           quantity_available numeric,
           current_price numeric,
           average_price numeric,
           unrealized_pnl numeric,
           currency text
         )
        where current_position.ticker =
              pg_catalog.upper(pg_catalog.btrim(position.ticker))
     );

  insert into public.dashboard_positions (
    environment,
    ticker,
    instrument_ticker,
    quantity,
    quantity_available,
    current_price,
    average_price,
    unrealized_pnl,
    currency,
    as_of
  )
  select p_environment,
         pg_catalog.upper(pg_catalog.btrim(position.ticker)),
         pg_catalog.upper(pg_catalog.btrim(position.instrument_ticker)),
         position.quantity,
         position.quantity_available,
         position.current_price,
         position.average_price,
         position.unrealized_pnl,
         pg_catalog.upper(pg_catalog.btrim(position.currency)),
         pg_catalog.clock_timestamp()
    from pg_catalog.jsonb_to_recordset(p_positions) as position (
      ticker text,
      instrument_ticker text,
      quantity numeric,
      quantity_available numeric,
      current_price numeric,
      average_price numeric,
      unrealized_pnl numeric,
      currency text
    )
  on conflict (environment, ticker) do update
    set instrument_ticker = excluded.instrument_ticker,
        quantity = excluded.quantity,
        quantity_available = excluded.quantity_available,
        current_price = excluded.current_price,
        average_price = excluded.average_price,
        unrealized_pnl = excluded.unrealized_pnl,
        currency = excluded.currency,
        as_of = excluded.as_of;
  return true;
end;
$$;

create function public.rpc_get_dashboard_positions(p_environment text)
returns setof public.dashboard_positions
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
    select position.*
      from public.dashboard_positions as position
     where position.environment = p_environment
     order by position.ticker;
end;
$$;

create function public.rpc_get_dashboard_cards(p_environment text)
returns setof public.trade_cards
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
    select card.*
      from public.trade_cards as card
     where card.environment = p_environment
       and card.status in (
         'notified', 'approved', 'executing', 'entry_filled', 'protected'
       )
     order by card.created_at desc
     limit 500;
end;
$$;

create or replace function public.rpc_get_orders_for_environment(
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
  perform app_private.assert_owner_or_worker();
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

create function public.rpc_get_audit_log_for_environment(
  p_environment text,
  p_limit integer default 100,
  p_before timestamptz default null
)
returns table (
  id uuid,
  occurred_at timestamptz,
  environment text,
  card_id uuid,
  event_type text,
  details jsonb,
  actor_email text
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner_or_worker();
  if p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception 'Audit limit must be between 1 and 500';
  end if;
  return query
    select event.id,
           event.occurred_at,
           event.environment,
           event.card_id,
           event.event_type,
           event.details,
           event.actor_email
      from public.audit_log as event
     where event.environment = p_environment
       and (p_before is null or event.occurred_at < p_before)
     order by event.occurred_at desc
     limit p_limit;
end;
$$;

create or replace function public.rpc_get_kill_switch()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
begin
  perform app_private.assert_owner_or_worker();
  select flags.kill_switch
    into v_enabled
    from public.bot_flags as flags
   where flags.singleton;
  return coalesce(v_enabled, true);
end;
$$;

revoke execute on function public.rpc_sync_supported_tickers(text, jsonb)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_is_supported_ticker(text, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_sync_dashboard_positions(text, jsonb)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_dashboard_positions(text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_dashboard_cards(text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_audit_log_for_environment(
  text, integer, timestamptz
) from public, anon, authenticated, service_role;

grant execute on function public.rpc_sync_supported_tickers(text, jsonb)
  to service_role;
grant execute on function public.rpc_is_supported_ticker(text, text)
  to authenticated, service_role;
grant execute on function public.rpc_sync_dashboard_positions(text, jsonb)
  to service_role;
grant execute on function public.rpc_get_dashboard_positions(text)
  to authenticated, service_role;
grant execute on function public.rpc_get_dashboard_cards(text)
  to authenticated, service_role;
grant execute on function public.rpc_get_orders_for_environment(
  text, uuid, integer
) to authenticated, service_role;
grant execute on function public.rpc_get_audit_log_for_environment(
  text, integer, timestamptz
) to authenticated, service_role;
grant execute on function public.rpc_get_day_state_for_environment(date, text)
  to authenticated, service_role;
grant execute on function public.rpc_get_kill_switch()
  to authenticated, service_role;

commit;
