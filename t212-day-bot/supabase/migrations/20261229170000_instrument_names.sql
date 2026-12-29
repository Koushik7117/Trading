begin;

alter table public.supported_tickers add column instrument_name text;
alter table public.trade_cards add column instrument_name text;

create or replace function public.rpc_sync_supported_tickers(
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
    environment, ticker, instrument_ticker, instrument_name, updated_at
  )
  select p_environment,
         pg_catalog.upper(pg_catalog.btrim(item.symbol)),
         pg_catalog.upper(pg_catalog.btrim(item.ticker)),
         pg_catalog.max(nullif(pg_catalog.left(
           pg_catalog.btrim(pg_catalog.regexp_replace(item.name, '[[:cntrl:]]', ' ', 'g')),
           200
         ), '')),
         pg_catalog.clock_timestamp()
    from pg_catalog.jsonb_to_recordset(p_tickers)
      as item(symbol text, ticker text, name text)
   group by pg_catalog.upper(pg_catalog.btrim(item.symbol)),
            pg_catalog.upper(pg_catalog.btrim(item.ticker))
  on conflict (environment, ticker) do update
    set instrument_ticker = excluded.instrument_ticker,
        instrument_name = coalesce(excluded.instrument_name, public.supported_tickers.instrument_name),
        updated_at = excluded.updated_at;

  update public.trade_cards as card
     set instrument_name = supported.instrument_name
    from public.supported_tickers as supported
   where card.environment = p_environment
     and card.environment = supported.environment
     and card.ticker = supported.ticker
     and card.instrument_name is null
     and supported.instrument_name is not null;
  return true;
end;
$$;

create function app_private.snapshot_card_instrument_name()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  select supported.instrument_name
    into new.instrument_name
    from public.supported_tickers as supported
   where supported.environment = new.environment
     and supported.ticker = new.ticker;
  return new;
end;
$$;

create trigger trade_card_instrument_name
before insert on public.trade_cards
for each row execute function app_private.snapshot_card_instrument_name();

create function public.rpc_get_watchlist_instrument_names(p_environment text)
returns table (ticker text, instrument_name text)
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner();
  if p_environment is null or p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  return query
    select watchlist.ticker, supported.instrument_name
      from public.watchlist as watchlist
      left join public.supported_tickers as supported
        on supported.environment = p_environment
       and supported.ticker = watchlist.ticker;
end;
$$;

revoke all on function app_private.snapshot_card_instrument_name() from public, anon, authenticated;
revoke all on function public.rpc_get_watchlist_instrument_names(text) from public, anon, authenticated;
grant execute on function public.rpc_get_watchlist_instrument_names(text) to authenticated;

commit;
