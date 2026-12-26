begin;

alter table public.trade_cards
  add column card_kind text not null default 'order'
    check (card_kind in ('order', 'stop_replace')),
  add column previous_stop_price numeric(20, 8)
    check (previous_stop_price is null or previous_stop_price > 0),
  add column stop_change jsonb
    check (stop_change is null or pg_catalog.jsonb_typeof(stop_change) = 'object');

-- One row per approved stop change. A row in a working state is the durable
-- position lock: it has no expiry and survives worker restarts.
create table public.stop_replacements (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  card_id uuid not null unique references public.trade_cards (id) on delete cascade,
  parent_card_id uuid not null references public.trade_cards (id) on delete cascade,
  environment text not null check (environment in ('demo', 'live')),
  ticker text not null,
  quantity numeric(20, 8) not null check (quantity > 0),
  old_stop_price numeric(20, 8) not null check (old_stop_price > 0),
  new_stop_price numeric(20, 8) not null,
  old_broker_order_id text not null,
  new_broker_order_id text,
  restore_broker_order_id text,
  state text not null default 'proposed' check (
    state in (
      'proposed', 'claimed', 'cancelling', 'cancelled', 'submitting_new',
      'submitting_restore', 'completed', 'restored', 'aborted', 'stop_filled',
      'unprotected'
    )
  ),
  error_message text,
  followup_done boolean not null default false,
  created_at timestamptz not null default pg_catalog.clock_timestamp(),
  updated_at timestamptz not null default pg_catalog.clock_timestamp(),
  check (new_stop_price > old_stop_price)
);

create unique index stop_replacements_position_lock_uidx
  on public.stop_replacements (environment, ticker)
  where state in (
    'claimed', 'cancelling', 'cancelled', 'submitting_new', 'submitting_restore'
  );

alter table public.stop_replacements enable row level security;
revoke all on table public.stop_replacements
  from public, anon, authenticated, service_role;

-- A parent card keeps its cancelled stops next to the replacement.
alter table public.orders drop constraint orders_card_id_order_type_key;
create unique index orders_card_type_uidx
  on public.orders (card_id, order_type)
  where order_type <> 'stop';
create unique index orders_card_pending_stop_uidx
  on public.orders (card_id)
  where order_type = 'stop' and status = 'pending';

create function app_private.lock_position(p_environment text, p_ticker text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_environment || ':' || p_ticker, 0)
  );
end;
$$;

create function app_private.position_locked(p_environment text, p_ticker text)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select exists (
    select 1
      from public.stop_replacements as replacement
     where replacement.environment = p_environment
       and replacement.ticker = p_ticker
       and replacement.state in (
         'claimed', 'cancelling', 'cancelled', 'submitting_new',
         'submitting_restore'
       )
  );
$$;

create or replace function public.rpc_get_execution_cards(p_environment text)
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
       and card.card_kind = 'order'
       and card.status in ('approved', 'executing', 'entry_filled', 'protected')
       and (
         card.status <> 'approved'
         or card.expires_at > pg_catalog.clock_timestamp()
       )
     order by card.created_at;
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
  if v_card.card_kind <> 'order' then
    raise exception 'A stop-change card cannot be executed as an order'
      using errcode = '55000';
  end if;

  if v_safety_enabled then
    if p_max_trades is null or p_max_trades < 1 then
      raise exception 'Daily trade limit must be positive' using errcode = '22023';
    end if;
  end if;

  if v_card.side = 'sell' then
    perform app_private.lock_position(v_card.environment, v_card.ticker);
    -- Returned unchanged ('approved') so the exit waits for the stop change.
    if app_private.position_locked(v_card.environment, v_card.ticker) then
      return next v_card;
      return;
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
  v_found boolean;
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
     and (p_order_type <> 'stop' or order_row.broker_order_id = p_broker_order_id)
   for update;
  v_found := found;

  if v_found then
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

  if p_order_type = 'stop'
     and p_status in ('cancelled', 'rejected')
     and exists (
       select 1 from public.stop_replacements as replacement
        where replacement.parent_card_id = p_card_id
          and replacement.state in (
            'claimed', 'cancelling', 'cancelled', 'submitting_new',
            'submitting_restore'
          )
     ) then
    raise exception 'The protective stop is being replaced' using errcode = '55000';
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

  if v_found then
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

create function public.rpc_create_stop_change_card(
  p_environment text,
  p_parent_card_id uuid,
  p_quantity numeric,
  p_reference_price numeric,
  p_old_stop_price numeric,
  p_new_stop_price numeric,
  p_old_broker_order_id text,
  p_setup_name text,
  p_fingerprint text,
  p_stop_change jsonb
)
returns setof uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_parent public.trade_cards;
  v_card_id uuid;
begin
  perform app_private.assert_worker();

  select card.*
    into v_parent
    from public.trade_cards as card
   where card.id = p_parent_card_id
     and card.environment = p_environment;
  if not found then
    return;
  end if;
  perform app_private.lock_position(p_environment, v_parent.ticker);
  select card.*
    into v_parent
    from public.trade_cards as card
   where card.id = p_parent_card_id
   for update;

  if v_parent.card_kind <> 'order'
     or v_parent.side <> 'buy'
     or v_parent.status <> 'protected'
     or p_quantity > v_parent.quantity
     or app_private.position_locked(p_environment, v_parent.ticker)
     or not exists (
       select 1 from public.execution_intents as intent
        where intent.card_id = p_parent_card_id
          and intent.order_type = 'stop'
          and intent.status = 'submitted'
          and intent.broker_order_id = p_old_broker_order_id
          and intent.stop_price = p_old_stop_price
     )
     or exists (
       select 1
         from public.stop_replacements as replacement
         join public.trade_cards as proposal on proposal.id = replacement.card_id
        where replacement.parent_card_id = p_parent_card_id
          and replacement.state = 'proposed'
          and (
            (proposal.status = 'proposed'
              and proposal.created_at
                    > pg_catalog.clock_timestamp() - interval '5 minutes')
            or (proposal.status in ('notified', 'approved')
              and proposal.expires_at > pg_catalog.clock_timestamp())
          )
     ) then
    return;
  end if;

  insert into public.trade_cards (
    ticker, side, quantity, reference_price, entry_type, stop_price,
    target_price, max_loss_gbp, setup_name, environment, fingerprint,
    card_kind, previous_stop_price, stop_change
  )
  values (
    v_parent.ticker, 'sell', p_quantity, p_reference_price, 'market',
    p_new_stop_price, v_parent.target_price, 0, p_setup_name, p_environment,
    p_fingerprint, 'stop_replace', p_old_stop_price, p_stop_change
  )
  on conflict (environment, ticker, setup_name, candidate_date) do nothing
  returning id into v_card_id;
  if v_card_id is null then
    return;
  end if;

  insert into public.stop_replacements (
    card_id, parent_card_id, environment, ticker, quantity, old_stop_price,
    new_stop_price, old_broker_order_id
  )
  values (
    v_card_id, p_parent_card_id, p_environment, v_parent.ticker, p_quantity,
    p_old_stop_price, p_new_stop_price, p_old_broker_order_id
  );
  perform app_private.write_audit(
    'stop_replacement.proposed',
    p_environment,
    v_card_id,
    pg_catalog.jsonb_build_object(
      'parent_card_id', p_parent_card_id,
      'old_stop_price', p_old_stop_price,
      'new_stop_price', p_new_stop_price
    )
  );
  return next v_card_id;
end;
$$;

create function public.rpc_get_stop_replacements(p_environment text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  perform app_private.assert_worker();
  select coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.to_jsonb(replacement) || pg_catalog.jsonb_build_object(
        'card_status', card.status,
        'card_expires_at', card.expires_at,
        'card_fingerprint', card.fingerprint,
        'target_price', card.target_price
      )
      order by replacement.created_at
    ),
    '[]'::jsonb
  )
    into v_result
    from public.stop_replacements as replacement
    join public.trade_cards as card on card.id = replacement.card_id
   where replacement.environment = p_environment
     and (
       replacement.state in (
         'claimed', 'cancelling', 'cancelled', 'submitting_new',
         'submitting_restore'
       )
       or (replacement.state = 'proposed' and card.status = 'approved')
       or (replacement.state = 'unprotected' and not replacement.followup_done)
     );
  return v_result;
end;
$$;

create function public.rpc_get_stop_coverage(p_environment text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_result jsonb;
begin
  perform app_private.assert_worker();
  select coalesce(
    pg_catalog.jsonb_agg(
      pg_catalog.jsonb_build_object(
        'ticker', replacement.ticker,
        'quantity', replacement.quantity,
        'stop_price', replacement.old_stop_price
      )
    ),
    '[]'::jsonb
  )
    into v_result
    from public.stop_replacements as replacement
   where replacement.environment = p_environment
     and replacement.state in (
       'claimed', 'cancelling', 'cancelled', 'submitting_new',
       'submitting_restore', 'completed', 'restored'
     )
     and replacement.updated_at
           > pg_catalog.clock_timestamp() - interval '60 seconds';
  return v_result;
end;
$$;

create function public.rpc_claim_stop_replacement(p_id uuid)
returns setof public.stop_replacements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.stop_replacements;
  v_card public.trade_cards;
begin
  perform app_private.assert_worker();
  select replacement.*
    into v_row
    from public.stop_replacements as replacement
   where replacement.id = p_id;
  if not found then
    return;
  end if;
  perform app_private.lock_position(v_row.environment, v_row.ticker);
  select replacement.*
    into v_row
    from public.stop_replacements as replacement
   where replacement.id = p_id
   for update;
  select card.*
    into v_card
    from public.trade_cards as card
   where card.id = v_row.card_id
   for update;

  -- An empty result means "not now": an approved exit takes priority.
  if v_row.state <> 'proposed'
     or v_card.status <> 'approved'
     or v_card.expires_at <= pg_catalog.clock_timestamp()
     or app_private.position_locked(v_row.environment, v_row.ticker)
     or exists (
       select 1 from public.trade_cards as exit_card
        where exit_card.environment = v_row.environment
          and exit_card.ticker = v_row.ticker
          and exit_card.card_kind = 'order'
          and exit_card.side = 'sell'
          and (
            exit_card.status = 'executing'
            or (exit_card.status = 'approved'
              and exit_card.expires_at > pg_catalog.clock_timestamp())
          )
     ) then
    return;
  end if;

  if not exists (
    select 1
      from public.trade_cards as parent
      join public.execution_intents as intent
        on intent.card_id = parent.id and intent.order_type = 'stop'
     where parent.id = v_row.parent_card_id
       and parent.status = 'protected'
       and intent.status = 'submitted'
       and intent.broker_order_id = v_row.old_broker_order_id
  ) then
    update public.trade_cards
       set status = 'failed', updated_at = pg_catalog.clock_timestamp()
     where id = v_row.card_id;
    update public.stop_replacements
       set state = 'aborted',
           error_message = 'The protective stop changed before this approval was used.',
           updated_at = pg_catalog.clock_timestamp()
     where id = p_id
    returning * into v_row;
    perform app_private.write_audit(
      'stop_replacement.aborted', v_row.environment, v_row.card_id,
      pg_catalog.jsonb_build_object('reason', v_row.error_message)
    );
    return next v_row;
    return;
  end if;

  update public.trade_cards
     set status = 'executing', updated_at = pg_catalog.clock_timestamp()
   where id = v_row.card_id;
  update public.stop_replacements
     set state = 'claimed', updated_at = pg_catalog.clock_timestamp()
   where id = p_id
  returning * into v_row;
  perform app_private.write_audit(
    'stop_replacement.claimed', v_row.environment, v_row.card_id, '{}'::jsonb
  );
  return next v_row;
end;
$$;

create function public.rpc_advance_stop_replacement(
  p_id uuid,
  p_expected_state text,
  p_new_state text,
  p_error_message text default null
)
returns setof public.stop_replacements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.stop_replacements;
begin
  perform app_private.assert_worker();
  if not (
    (p_expected_state = p_new_state and p_expected_state in (
      'claimed', 'cancelling', 'cancelled', 'submitting_new',
      'submitting_restore'))
    or (p_expected_state = 'claimed' and p_new_state = 'cancelling')
    or (p_expected_state = 'cancelling' and p_new_state = 'cancelled')
    or (p_expected_state = 'cancelled'
      and p_new_state in ('submitting_new', 'submitting_restore'))
    or (p_expected_state = 'submitting_new' and p_new_state = 'submitting_restore')
  ) then
    raise exception 'Invalid stop-replacement transition' using errcode = '22023';
  end if;

  update public.stop_replacements
     set state = p_new_state,
         error_message = pg_catalog.left(p_error_message, 500),
         -- A same-state note must not move the reconciliation window.
         updated_at = case
           when p_expected_state = p_new_state then updated_at
           else pg_catalog.clock_timestamp()
         end
   where id = p_id and state = p_expected_state
  returning * into v_row;
  if not found then
    raise exception 'Stop replacement changed state concurrently' using errcode = '40001';
  end if;

  if p_expected_state <> p_new_state then
    if p_new_state = 'cancelled' then
      update public.orders
         set status = 'cancelled', updated_at = pg_catalog.clock_timestamp()
       where card_id = v_row.parent_card_id
         and order_type = 'stop'
         and status = 'pending'
         and broker_order_id = v_row.old_broker_order_id;
    end if;
    perform app_private.write_audit(
      'stop_replacement.' || p_new_state, v_row.environment, v_row.card_id,
      pg_catalog.jsonb_build_object('reason', v_row.error_message)
    );
  end if;
  return next v_row;
end;
$$;

create function public.rpc_finish_stop_replacement(
  p_id uuid,
  p_expected_state text,
  p_outcome text,
  p_broker_order_id text default null,
  p_message text default null
)
returns setof public.stop_replacements
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.stop_replacements;
  v_stop_price numeric;
begin
  perform app_private.assert_worker();
  if not coalesce(
    (p_outcome = 'completed' and p_expected_state = 'submitting_new')
    or (p_outcome = 'restored' and p_expected_state = 'submitting_restore')
    or (p_outcome = 'aborted' and p_expected_state in ('proposed', 'claimed'))
    or (p_outcome = 'stop_filled'
      and p_expected_state in ('claimed', 'cancelling'))
    or (p_outcome = 'unprotected' and p_expected_state in (
      'claimed', 'cancelling', 'cancelled', 'submitting_new',
      'submitting_restore')),
    false
  ) then
    raise exception 'Invalid stop-replacement outcome' using errcode = '22023';
  end if;

  update public.stop_replacements
     set state = p_outcome,
         error_message = pg_catalog.left(p_message, 500),
         new_broker_order_id = case
           when p_outcome = 'completed' then p_broker_order_id
           else new_broker_order_id
         end,
         restore_broker_order_id = case
           when p_outcome = 'restored' then p_broker_order_id
           else restore_broker_order_id
         end,
         updated_at = pg_catalog.clock_timestamp()
   where id = p_id and state = p_expected_state
  returning * into v_row;
  if not found then
    raise exception 'Stop replacement changed state concurrently' using errcode = '40001';
  end if;

  if p_outcome in ('completed', 'restored') then
    if p_broker_order_id is null or p_broker_order_id = '' then
      raise exception 'A broker order id is required' using errcode = '22023';
    end if;
    v_stop_price := case
      when p_outcome = 'completed' then v_row.new_stop_price
      else v_row.old_stop_price
    end;
    insert into public.orders (
      card_id, broker_order_id, order_type, status, side, quantity
    )
    values (
      v_row.parent_card_id, p_broker_order_id, 'stop', 'pending', 'sell',
      v_row.quantity
    );
    update public.execution_intents
       set broker_order_id = p_broker_order_id,
           stop_price = v_stop_price,
           quantity = v_row.quantity,
           status = 'submitted',
           error_message = null,
           updated_at = pg_catalog.clock_timestamp()
     where card_id = v_row.parent_card_id and order_type = 'stop';
    if not found then
      raise exception 'The parent stop intent is missing' using errcode = '55000';
    end if;
  elsif p_outcome = 'unprotected' then
    update public.trade_cards
       set status = 'failed', updated_at = pg_catalog.clock_timestamp()
     where id = v_row.parent_card_id
       and status in ('entry_filled', 'protected');
  end if;

  update public.trade_cards
     set status = case when p_outcome = 'completed' then 'closed' else 'failed' end,
         updated_at = pg_catalog.clock_timestamp()
   where id = v_row.card_id;
  perform app_private.write_audit(
    'stop_replacement.' || p_outcome, v_row.environment, v_row.card_id,
    pg_catalog.jsonb_build_object(
      'parent_card_id', v_row.parent_card_id,
      'broker_order_id', p_broker_order_id,
      'reason', v_row.error_message
    )
  );
  return next v_row;
end;
$$;

create function public.rpc_complete_stop_followup(p_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  update public.stop_replacements
     set followup_done = true, updated_at = pg_catalog.clock_timestamp()
   where id = p_id and state = 'unprotected';
  return found;
end;
$$;

-- Manual release from the Supabase SQL Editor, only after checking Trading 212.
create function app_private.resolve_stop_replacement(p_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.stop_replacements;
begin
  update public.stop_replacements
     set state = 'unprotected',
         error_message = pg_catalog.left(p_note, 500),
         followup_done = true,
         updated_at = pg_catalog.clock_timestamp()
   where id = p_id
     and state in (
       'claimed', 'cancelling', 'cancelled', 'submitting_new',
       'submitting_restore'
     )
  returning * into v_row;
  if not found then
    raise exception 'No locked stop replacement has that id';
  end if;
  update public.trade_cards
     set status = 'failed', updated_at = pg_catalog.clock_timestamp()
   where id = v_row.card_id
      or (id = v_row.parent_card_id and status in ('entry_filled', 'protected'));
  perform app_private.write_audit(
    'stop_replacement.manually_resolved', v_row.environment, v_row.card_id,
    pg_catalog.jsonb_build_object('note', v_row.error_message)
  );
end;
$$;

revoke execute on function app_private.lock_position(text, text)
  from public, anon, authenticated, service_role;
revoke execute on function app_private.position_locked(text, text)
  from public, anon, authenticated, service_role;
revoke execute on function app_private.resolve_stop_replacement(uuid, text)
  from public, anon, authenticated, service_role;

revoke execute on function public.rpc_create_stop_change_card(
  text, uuid, numeric, numeric, numeric, numeric, text, text, text, jsonb
) from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_stop_replacements(text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_get_stop_coverage(text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_claim_stop_replacement(uuid)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_advance_stop_replacement(uuid, text, text, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_finish_stop_replacement(uuid, text, text, text, text)
  from public, anon, authenticated, service_role;
revoke execute on function public.rpc_complete_stop_followup(uuid)
  from public, anon, authenticated, service_role;

grant execute on function public.rpc_create_stop_change_card(
  text, uuid, numeric, numeric, numeric, numeric, text, text, text, jsonb
) to service_role;
grant execute on function public.rpc_get_stop_replacements(text) to service_role;
grant execute on function public.rpc_get_stop_coverage(text) to service_role;
grant execute on function public.rpc_claim_stop_replacement(uuid) to service_role;
grant execute on function public.rpc_advance_stop_replacement(uuid, text, text, text)
  to service_role;
grant execute on function public.rpc_finish_stop_replacement(uuid, text, text, text, text)
  to service_role;
grant execute on function public.rpc_complete_stop_followup(uuid) to service_role;

-- The dashboard shows the stop that is actually working, not the entry's
-- original stop. Cards themselves are unchanged, so fingerprints still match.
create or replace function public.rpc_get_dashboard_cards(p_environment text)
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
    select shown.*
      from public.trade_cards as card
      left join public.execution_intents as intent
        on intent.card_id = card.id
       and intent.order_type = 'stop'
       and intent.status = 'submitted'
     cross join lateral pg_catalog.jsonb_populate_record(
       card,
       case
         when card.card_kind = 'order' and intent.stop_price is not null
           then pg_catalog.jsonb_build_object('stop_price', intent.stop_price)
         else '{}'::jsonb
       end
     ) as shown
     where card.environment = p_environment
       and card.status in (
         'notified', 'approved', 'executing', 'entry_filled', 'protected'
       )
     order by card.created_at desc
     limit 500;
end;
$$;

commit;
