begin;

create function public.rpc_get_daily_pnl_history(
  p_environment text,
  p_start_date date,
  p_end_date date
)
returns table (trade_date date, daily_pnl_gbp numeric)
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform app_private.assert_owner_or_worker();
  if p_environment is null or p_environment not in ('demo', 'live')
     or p_start_date is null or p_end_date is null
     or p_start_date > p_end_date or p_end_date - p_start_date > 89 then
    raise exception 'Invalid P&L history request' using errcode = '22023';
  end if;

  return query
    select state.trade_date, state.daily_pnl_gbp
      from public.day_state as state
     where state.environment = p_environment
       and state.trade_date between p_start_date and p_end_date
     order by state.trade_date;
end;
$$;

revoke all on function public.rpc_get_daily_pnl_history(text, date, date)
  from public, anon, authenticated, service_role;
grant execute on function public.rpc_get_daily_pnl_history(text, date, date)
  to authenticated, service_role;

commit;
