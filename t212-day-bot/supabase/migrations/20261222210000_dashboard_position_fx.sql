begin;

alter table public.dashboard_positions
  add column gbp_usd numeric check (
    gbp_usd is null or (
      gbp_usd > 0 and gbp_usd not in ('NaN'::numeric, 'Infinity'::numeric)
    )
  );

create or replace function public.rpc_sync_dashboard_positions(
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
        currency text,
        gbp_usd numeric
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
        or (
          position.gbp_usd is not null
          and (
            position.gbp_usd <= 0
            or position.gbp_usd in ('NaN'::numeric, 'Infinity'::numeric)
          )
        )
  ) then
    raise exception 'Position snapshot contains invalid values'
      using errcode = '22023';
  end if;

  delete from public.dashboard_positions as current_position
   where current_position.environment = p_environment
     and not exists (
       select 1
         from pg_catalog.jsonb_to_recordset(p_positions) as position (
           ticker text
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
    as_of,
    gbp_usd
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
         pg_catalog.clock_timestamp(),
         position.gbp_usd
    from pg_catalog.jsonb_to_recordset(p_positions) as position (
      ticker text,
      instrument_ticker text,
      quantity numeric,
      quantity_available numeric,
      current_price numeric,
      average_price numeric,
      unrealized_pnl numeric,
      currency text,
      gbp_usd numeric
    )
  on conflict (environment, ticker) do update
    set instrument_ticker = excluded.instrument_ticker,
        quantity = excluded.quantity,
        quantity_available = excluded.quantity_available,
        current_price = excluded.current_price,
        average_price = excluded.average_price,
        unrealized_pnl = excluded.unrealized_pnl,
        currency = excluded.currency,
        as_of = excluded.as_of,
        gbp_usd = excluded.gbp_usd;
  return true;
end;
$$;

commit;
