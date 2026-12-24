begin;

alter table public.trade_cards
  add column candidate_source text not null default 'watchlist'
  check (candidate_source in ('watchlist', 'market_mover')),
  add column mover_data jsonb;

create function public.rpc_create_mover_trade_card(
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
  p_headlines jsonb default '[]'::jsonb,
  p_mover_data jsonb default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_card_id uuid;
  v_market_time timestamp;
  v_now timestamptz;
begin
  perform app_private.assert_worker();
  if p_mover_data is null or pg_catalog.jsonb_typeof(p_mover_data) <> 'object' then
    raise exception 'Market-mover data is required' using errcode = '22023';
  end if;
  v_now := pg_catalog.clock_timestamp();
  v_market_time := v_now at time zone 'America/New_York';
  if p_mover_data ->> 'session_date' is distinct from pg_catalog.to_char(v_market_time, 'YYYY-MM-DD')
     or coalesce(p_mover_data ->> 'session_close', '') !~ '^([01][0-9]|2[0-3]):[0-5][0-9]$' then
    raise exception 'Market-mover session is invalid' using errcode = '22023';
  end if;
  if v_market_time::time < time '09:30'
     or (p_mover_data ->> 'session_close')::time > time '16:00'
     or v_market_time::time >= (p_mover_data ->> 'session_close')::time then
    raise exception 'Market-mover cards require an open regular market' using errcode = '55000';
  end if;
  if p_mover_data ->> 'updated_at' is null or p_mover_data ->> 'quote_updated_at' is null
     or (p_mover_data ->> 'updated_at')::timestamptz < v_now - interval '2 minutes'
     or (p_mover_data ->> 'updated_at')::timestamptz > v_now + interval '30 seconds'
     or (p_mover_data ->> 'quote_updated_at')::timestamptz < v_now - interval '2 minutes'
     or (p_mover_data ->> 'quote_updated_at')::timestamptz > v_now + interval '30 seconds' then
    raise exception 'Market-mover data is stale' using errcode = '55000';
  end if;
  v_card_id := public.rpc_create_trade_card(
    p_ticker, p_side, p_quantity, p_reference_price, p_entry_type,
    p_limit_price, p_stop_price, p_target_price, p_max_loss_gbp, p_setup_name,
    p_environment, p_fingerprint, p_time_machine_odds, p_headlines
  );
  update public.trade_cards set candidate_source = 'market_mover', mover_data = p_mover_data
    where id = v_card_id;
  return v_card_id;
end;
$$;

revoke all on function public.rpc_create_mover_trade_card(
  text, text, numeric, numeric, text, numeric, numeric, numeric, numeric,
  text, text, text, numeric, jsonb, jsonb
) from public, anon, authenticated;
grant execute on function public.rpc_create_mover_trade_card(
  text, text, numeric, numeric, text, numeric, numeric, numeric, numeric,
  text, text, text, numeric, jsonb, jsonb
) to service_role;

commit;
