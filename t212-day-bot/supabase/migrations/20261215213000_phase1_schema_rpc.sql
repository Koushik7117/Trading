create schema if not exists extensions;
create extension if not exists pgcrypto with schema extensions;
create schema if not exists app_private;

create table public.watchlist (
  ticker text primary key check (ticker ~ '^[A-Z][A-Z0-9.]{0,9}$'),
  enabled boolean not null default true,
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now()
);

create table public.trade_cards (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  ticker text not null check (ticker ~ '^[A-Z][A-Z0-9.]{0,9}$'),
  side text not null check (side in ('buy', 'sell')),
  quantity numeric(20, 8) not null check (quantity > 0),
  reference_price numeric(20, 8) not null check (reference_price > 0),
  entry_type text not null check (entry_type in ('market', 'limit')),
  limit_price numeric(20, 8),
  stop_price numeric(20, 8) check (stop_price is null or stop_price > 0),
  target_price numeric(20, 8) check (target_price is null or target_price > 0),
  max_loss_gbp numeric(12, 2) not null check (max_loss_gbp >= 0),
  setup_name text not null check (pg_catalog.length(setup_name) between 1 and 100),
  time_machine_odds numeric(5, 2) check (
    time_machine_odds is null or time_machine_odds between 0 and 100
  ),
  headlines jsonb not null default '[]'::jsonb
    check (pg_catalog.jsonb_typeof(headlines) = 'array'),
  environment text not null check (environment in ('demo', 'live')),
  expires_at timestamptz,
  fingerprint text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  status text not null default 'proposed' check (
    status in (
      'proposed',
      'notified',
      'approved',
      'rejected',
      'expired',
      'executing',
      'entry_filled',
      'protected',
      'closed',
      'failed'
    )
  ),
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  check (
    (entry_type = 'market' and limit_price is null)
    or (entry_type = 'limit' and limit_price is not null and limit_price > 0)
  )
);

create table public.approvals (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  card_id uuid not null unique references public.trade_cards (id) on delete cascade,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz not null,
  used_at timestamptz,
  decision text check (decision in ('approved', 'rejected', 'expired')),
  created_at timestamptz not null default pg_catalog.now(),
  check ((used_at is null) = (decision is null))
);

create table public.orders (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  card_id uuid not null references public.trade_cards (id),
  broker_order_id text not null unique check (
    pg_catalog.length(broker_order_id) between 1 and 128
  ),
  order_type text not null check (order_type in ('entry', 'stop', 'target', 'exit')),
  status text not null check (status in ('pending', 'filled', 'cancelled', 'rejected')),
  side text not null check (side in ('buy', 'sell')),
  quantity numeric(20, 8) not null check (quantity > 0),
  fill_price numeric(20, 8) check (fill_price is null or fill_price > 0),
  created_at timestamptz not null default pg_catalog.now(),
  updated_at timestamptz not null default pg_catalog.now(),
  filled_at timestamptz,
  unique (card_id, order_type),
  check ((status = 'filled') = (fill_price is not null))
);

create table public.day_state (
  trade_date date primary key,
  starting_equity_gbp numeric(14, 2) not null check (starting_equity_gbp > 0),
  realised_pnl_gbp numeric(14, 2) not null default 0,
  unrealised_pnl_gbp numeric(14, 2) not null default 0,
  halted boolean not null default false,
  updated_at timestamptz not null default pg_catalog.now()
);

create table public.bot_flags (
  singleton boolean primary key default true check (singleton),
  kill_switch boolean not null default false,
  owner_email text check (
    owner_email is null
    or owner_email ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
  ),
  updated_at timestamptz not null default pg_catalog.now()
);

insert into public.bot_flags (singleton)
values (true)
on conflict (singleton) do nothing;

create table public.audit_log (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  occurred_at timestamptz not null default pg_catalog.now(),
  environment text not null check (environment in ('demo', 'live')),
  card_id uuid references public.trade_cards (id),
  event_type text not null check (event_type ~ '^[a-z][a-z0-9_.-]{0,99}$'),
  details jsonb not null default '{}'::jsonb
    check (pg_catalog.jsonb_typeof(details) = 'object'),
  actor_email text
);

create index trade_cards_status_expiry_idx
  on public.trade_cards (status, expires_at);
create index orders_card_created_idx
  on public.orders (card_id, created_at desc);
create index audit_log_occurred_idx
  on public.audit_log (occurred_at desc);

alter table public.watchlist enable row level security;
alter table public.trade_cards enable row level security;
alter table public.approvals enable row level security;
alter table public.orders enable row level security;
alter table public.day_state enable row level security;
alter table public.bot_flags enable row level security;
alter table public.audit_log enable row level security;

revoke all on table
  public.watchlist,
  public.trade_cards,
  public.approvals,
  public.orders,
  public.day_state,
  public.bot_flags,
  public.audit_log
from public, anon, authenticated, service_role;

create function app_private.assert_worker()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Worker role required' using errcode = '42501';
  end if;
end;
$$;

create function app_private.assert_owner()
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner_email text;
  v_caller_email text;
begin
  if auth.role() is distinct from 'authenticated' then
    raise exception 'Authenticated owner required' using errcode = '42501';
  end if;

  select pg_catalog.lower(flags.owner_email)
    into v_owner_email
    from public.bot_flags as flags
   where flags.singleton;

  v_caller_email := pg_catalog.lower(auth.jwt() ->> 'email');
  if v_owner_email is null or v_caller_email is distinct from v_owner_email then
    raise exception 'Only OWNER_EMAIL may perform this action' using errcode = '42501';
  end if;
end;
$$;

create function app_private.assert_owner_or_worker()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.role() = 'service_role' then
    return;
  end if;
  perform app_private.assert_owner();
end;
$$;

create function app_private.redact_sensitive_json(p_value jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  case pg_catalog.jsonb_typeof(p_value)
    when 'object' then
      select coalesce(
        pg_catalog.jsonb_object_agg(
          entry.key,
          case
            when entry.key ~* '(key|secret|token|password|authorization|credential)'
              then pg_catalog.to_jsonb('[REDACTED]'::text)
            else app_private.redact_sensitive_json(entry.value)
          end
        ),
        '{}'::jsonb
      )
        into v_result
        from pg_catalog.jsonb_each(p_value) as entry;
      return v_result;
    when 'array' then
      select coalesce(
        pg_catalog.jsonb_agg(app_private.redact_sensitive_json(entry.value)),
        '[]'::jsonb
      )
        into v_result
        from pg_catalog.jsonb_array_elements(p_value) as entry(value);
      return v_result;
    else
      return p_value;
  end case;
end;
$$;

create function app_private.write_audit(
  p_event_type text,
  p_environment text,
  p_card_id uuid,
  p_details jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  insert into public.audit_log (
    event_type,
    environment,
    card_id,
    details,
    actor_email
  )
  values (
    p_event_type,
    p_environment,
    p_card_id,
    app_private.redact_sensitive_json(
      case
        when p_details is null then '{}'::jsonb
        when pg_catalog.jsonb_typeof(p_details) = 'object' then p_details
        else pg_catalog.jsonb_build_object('value', p_details)
      end
    ),
    auth.jwt() ->> 'email'
  )
  returning id into v_id;

  return v_id;
end;
$$;

create function public.rpc_configure_owner_email(
  p_owner_email text,
  p_environment text
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();

  if p_owner_email is null
     or p_owner_email !~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'A valid OWNER_EMAIL is required';
  end if;

  update public.bot_flags
     set owner_email = pg_catalog.lower(pg_catalog.btrim(p_owner_email)),
         updated_at = pg_catalog.clock_timestamp()
   where singleton;

  perform app_private.write_audit(
    'owner_email.configured',
    p_environment,
    null,
    '{}'::jsonb
  );
  return true;
end;
$$;

create function public.rpc_get_watchlist()
returns table (
  ticker text,
  enabled boolean,
  created_at timestamptz,
  updated_at timestamptz
)
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner_or_worker();
  return query
    select item.ticker, item.enabled, item.created_at, item.updated_at
      from public.watchlist as item
     order by item.ticker;
end;
$$;

create function public.rpc_set_watchlist_ticker(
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

create function public.rpc_create_trade_card(
  p_ticker text,
  p_side text,
  p_quantity numeric,
  p_reference_price numeric,
  p_entry_type text,
  p_limit_price numeric,
  p_stop_price numeric,
  p_target_price numeric,
  p_max_loss_gbp numeric,
  p_setup_name text,
  p_environment text,
  p_fingerprint text,
  p_time_machine_odds numeric default null,
  p_headlines jsonb default '[]'::jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card_id uuid;
begin
  perform app_private.assert_worker();

  insert into public.trade_cards (
    ticker,
    side,
    quantity,
    reference_price,
    entry_type,
    limit_price,
    stop_price,
    target_price,
    max_loss_gbp,
    setup_name,
    environment,
    fingerprint,
    time_machine_odds,
    headlines
  )
  values (
    pg_catalog.upper(pg_catalog.btrim(p_ticker)),
    p_side,
    p_quantity,
    p_reference_price,
    p_entry_type,
    p_limit_price,
    p_stop_price,
    p_target_price,
    p_max_loss_gbp,
    p_setup_name,
    p_environment,
    p_fingerprint,
    p_time_machine_odds,
    p_headlines
  )
  returning id into v_card_id;

  perform app_private.write_audit(
    'trade_card.proposed',
    p_environment,
    v_card_id,
    pg_catalog.jsonb_build_object('ticker', pg_catalog.upper(p_ticker), 'side', p_side)
  );
  return v_card_id;
end;
$$;

create function public.rpc_mark_trade_card_notified(
  p_card_id uuid,
  p_raw_token text,
  p_expiry_minutes integer
)
returns setof public.trade_cards
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_expiry timestamptz;
  v_token_hash text;
begin
  perform app_private.assert_worker();

  if p_raw_token is null or pg_catalog.length(p_raw_token) not between 32 and 512 then
    raise exception 'Approval token must be between 32 and 512 characters';
  end if;
  if p_expiry_minutes is null or p_expiry_minutes not between 1 and 1440 then
    raise exception 'Expiry must be between 1 and 1440 minutes';
  end if;

  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id
   for update;

  if not found or v_card.status <> 'proposed' then
    raise exception 'Trade card is not in proposed state' using errcode = '55000';
  end if;

  v_expiry := pg_catalog.clock_timestamp()
    + pg_catalog.make_interval(mins => p_expiry_minutes);
  v_token_hash := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(p_raw_token, 'UTF8'), 'sha256'),
    'hex'
  );

  insert into public.approvals (card_id, token_hash, expires_at)
  values (p_card_id, v_token_hash, v_expiry);

  update public.trade_cards
     set status = 'notified',
         expires_at = v_expiry,
         updated_at = pg_catalog.clock_timestamp()
   where id = p_card_id
  returning * into v_card;

  perform app_private.write_audit(
    'trade_card.notified',
    v_card.environment,
    p_card_id,
    pg_catalog.jsonb_build_object('expires_at', v_expiry)
  );
  return next v_card;
end;
$$;

create function public.rpc_expire_cards()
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
     where card.status = 'notified'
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

create function public.rpc_get_card_for_approval(
  p_card_id uuid,
  p_raw_token text
)
returns setof public.trade_cards
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_approval public.approvals;
  v_token_hash text;
begin
  perform app_private.assert_owner();
  v_token_hash := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(p_raw_token, 'UTF8'), 'sha256'),
    'hex'
  );

  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id;
  if not found then
    raise exception 'Trade card was not found' using errcode = 'P0002';
  end if;

  select approval.*
    into v_approval
    from public.approvals as approval
   where approval.card_id = p_card_id
     and approval.token_hash = v_token_hash;
  if not found then
    raise exception 'Approval token is invalid' using errcode = 'P0001';
  end if;
  if v_approval.used_at is not null then
    raise exception 'Approval token has already been used' using errcode = 'P0001';
  end if;
  if v_card.status <> 'notified'
     or v_card.expires_at <= pg_catalog.clock_timestamp()
     or v_approval.expires_at <= pg_catalog.clock_timestamp() then
    raise exception 'Trade card has expired or is no longer awaiting approval'
      using errcode = 'P0001';
  end if;

  return next v_card;
end;
$$;

create function public.rpc_decide_card(
  p_card_id uuid,
  p_raw_token text,
  p_decision text
)
returns setof public.trade_cards
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_approval public.approvals;
  v_token_hash text;
begin
  perform app_private.assert_owner();

  if p_decision is null or p_decision not in ('approved', 'rejected') then
    raise exception 'Decision must be approved or rejected';
  end if;

  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id
   for update;
  if not found then
    raise exception 'Trade card was not found' using errcode = 'P0002';
  end if;

  v_token_hash := pg_catalog.encode(
    extensions.digest(pg_catalog.convert_to(p_raw_token, 'UTF8'), 'sha256'),
    'hex'
  );
  select approval.*
    into v_approval
    from public.approvals as approval
   where approval.card_id = p_card_id
     and approval.token_hash = v_token_hash
   for update;
  if not found then
    raise exception 'Approval token is invalid' using errcode = 'P0001';
  end if;
  if v_approval.used_at is not null then
    raise exception 'Approval token has already been used' using errcode = 'P0001';
  end if;
  if v_card.status <> 'notified' then
    raise exception 'Trade card is not awaiting a decision' using errcode = 'P0001';
  end if;
  if v_card.expires_at <= pg_catalog.clock_timestamp()
     or v_approval.expires_at <= pg_catalog.clock_timestamp() then
    raise exception 'Trade card has expired' using errcode = 'P0001';
  end if;

  update public.approvals
     set used_at = pg_catalog.clock_timestamp(),
         decision = p_decision
   where id = v_approval.id;

  update public.trade_cards
     set status = p_decision,
         updated_at = pg_catalog.clock_timestamp()
   where id = p_card_id
  returning * into v_card;

  perform app_private.write_audit(
    'trade_card.' || p_decision,
    v_card.environment,
    p_card_id,
    '{}'::jsonb
  );
  return next v_card;
end;
$$;

create function public.rpc_claim_approved_card(p_card_id uuid)
returns setof public.trade_cards
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card public.trade_cards;
  v_kill_switch boolean;
  v_day_halted boolean;
begin
  perform app_private.assert_worker();

  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = p_card_id
   for update;
  if not found or v_card.status <> 'approved' then
    raise exception 'Trade card is not approved' using errcode = '55000';
  end if;
  if v_card.expires_at <= pg_catalog.clock_timestamp() then
    raise exception 'Trade card has expired' using errcode = 'P0001';
  end if;

  select flags.kill_switch
    into v_kill_switch
    from public.bot_flags as flags
   where flags.singleton;
  if v_kill_switch then
    raise exception 'Kill switch is enabled' using errcode = '55000';
  end if;

  if v_card.side = 'buy' then
    select state.halted
      into v_day_halted
      from public.day_state as state
     where state.trade_date = (pg_catalog.now() at time zone 'UTC')::date;
    if coalesce(v_day_halted, false) then
      raise exception 'Trading day is halted' using errcode = '55000';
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

create function public.rpc_record_order(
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
       or v_order.quantity <> p_quantity then
      raise exception 'Order conflicts with the existing order ledger entry'
        using errcode = '23505';
    end if;
    if v_order.status = p_status and v_order.fill_price is not distinct from p_fill_price then
      return v_order.id;
    end if;
  end if;

  if p_order_type = 'entry' then
    if v_card.status <> 'executing'
       or p_side <> v_card.side
       or p_quantity <> v_card.quantity then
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

create function public.rpc_update_day_state(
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

  insert into public.day_state (
    trade_date,
    starting_equity_gbp,
    realised_pnl_gbp,
    unrealised_pnl_gbp,
    halted
  )
  values (
    p_trade_date,
    p_starting_equity_gbp,
    p_realised_pnl_gbp,
    p_unrealised_pnl_gbp,
    p_halted
  )
  on conflict (trade_date) do update
    set starting_equity_gbp = excluded.starting_equity_gbp,
        realised_pnl_gbp = excluded.realised_pnl_gbp,
        unrealised_pnl_gbp = excluded.unrealised_pnl_gbp,
        halted = excluded.halted,
        updated_at = pg_catalog.clock_timestamp()
  returning * into v_state;

  perform app_private.write_audit(
    'day_state.updated',
    p_environment,
    null,
    pg_catalog.jsonb_build_object(
      'trade_date', p_trade_date,
      'halted', p_halted,
      'realised_pnl_gbp', p_realised_pnl_gbp,
      'unrealised_pnl_gbp', p_unrealised_pnl_gbp
    )
  );
  return next v_state;
end;
$$;

create function public.rpc_get_day_state(p_trade_date date)
returns setof public.day_state
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner_or_worker();
  return query
    select state.*
      from public.day_state as state
     where state.trade_date = p_trade_date;
end;
$$;

create function public.rpc_set_kill_switch(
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

  update public.bot_flags
     set kill_switch = p_enabled,
         updated_at = pg_catalog.clock_timestamp()
   where singleton;

  perform app_private.write_audit(
    case when p_enabled then 'kill_switch.enabled' else 'kill_switch.disabled' end,
    p_environment,
    null,
    '{}'::jsonb
  );
  return p_enabled;
end;
$$;

create function public.rpc_get_kill_switch()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
begin
  perform app_private.assert_worker();
  select flags.kill_switch
    into v_enabled
    from public.bot_flags as flags
   where flags.singleton;
  return v_enabled;
end;
$$;

create function public.rpc_log_event(
  p_event_type text,
  p_environment text,
  p_card_id uuid,
  p_details jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  return app_private.write_audit(
    p_event_type,
    p_environment,
    p_card_id,
    p_details
  );
end;
$$;

create function public.rpc_get_orders(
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
  if p_limit is null or p_limit not between 1 and 500 then
    raise exception 'Order limit must be between 1 and 500';
  end if;

  return query
    select order_row.*
      from public.orders as order_row
     where p_card_id is null or order_row.card_id = p_card_id
     order by order_row.created_at desc
     limit p_limit;
end;
$$;

create function public.rpc_get_audit_log(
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
     where p_before is null or event.occurred_at < p_before
     order by event.occurred_at desc
     limit p_limit;
end;
$$;

revoke all on schema app_private from public, anon, authenticated, service_role;
revoke all on all functions in schema app_private from public, anon, authenticated, service_role;
revoke execute on all functions in schema public from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on tables from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke all on sequences from public, anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  revoke execute on functions from public, anon, authenticated, service_role;

grant execute on function public.rpc_configure_owner_email(text, text) to service_role;
grant execute on function public.rpc_get_watchlist() to authenticated, service_role;
grant execute on function public.rpc_set_watchlist_ticker(text, boolean, text) to authenticated, service_role;
grant execute on function public.rpc_create_trade_card(
  text, text, numeric, numeric, text, numeric, numeric, numeric, numeric,
  text, text, text, numeric, jsonb
) to service_role;
grant execute on function public.rpc_mark_trade_card_notified(uuid, text, integer) to service_role;
grant execute on function public.rpc_expire_cards() to service_role;
grant execute on function public.rpc_get_card_for_approval(uuid, text) to authenticated;
grant execute on function public.rpc_decide_card(uuid, text, text) to authenticated;
grant execute on function public.rpc_claim_approved_card(uuid) to service_role;
grant execute on function public.rpc_record_order(
  uuid, text, text, text, text, numeric, numeric
) to service_role;
grant execute on function public.rpc_update_day_state(
  date, numeric, numeric, numeric, boolean, text
) to service_role;
grant execute on function public.rpc_get_day_state(date) to authenticated, service_role;
grant execute on function public.rpc_set_kill_switch(boolean, text) to authenticated, service_role;
grant execute on function public.rpc_get_kill_switch() to service_role;
grant execute on function public.rpc_log_event(text, text, uuid, jsonb) to service_role;
grant execute on function public.rpc_get_orders(uuid, integer) to authenticated, service_role;
grant execute on function public.rpc_get_audit_log(integer, timestamptz) to authenticated, service_role;
