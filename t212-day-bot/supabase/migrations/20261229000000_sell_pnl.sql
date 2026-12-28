begin;

-- Both values are account-currency (GBP) display data; execution never reads them.
alter table public.orders add column realised_pnl_gbp numeric;
alter table public.trade_cards add column estimated_pnl_gbp numeric;

create function public.rpc_set_order_realised_pnl(
  p_order_id uuid, p_realised_pnl_gbp numeric
)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if p_realised_pnl_gbp is null
     or p_realised_pnl_gbp in ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric) then
    raise exception 'Realised P&L must be a finite number' using errcode = '22023';
  end if;
  update public.orders
     set realised_pnl_gbp = p_realised_pnl_gbp
   where id = p_order_id
     and side = 'sell'
     and order_type in ('stop', 'exit')
     and status = 'filled'
     and realised_pnl_gbp is null;
  return found;
end;
$$;

create function public.rpc_set_card_estimated_pnl(
  p_card_id uuid, p_estimated_pnl_gbp numeric
)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if p_estimated_pnl_gbp is null
     or p_estimated_pnl_gbp in ('NaN'::numeric, 'Infinity'::numeric, '-Infinity'::numeric) then
    raise exception 'Estimated P&L must be a finite number' using errcode = '22023';
  end if;
  update public.trade_cards
     set estimated_pnl_gbp = p_estimated_pnl_gbp
   where id = p_card_id
     and side = 'sell'
     and status = 'proposed'
     and estimated_pnl_gbp is null;
  return found;
end;
$$;

revoke all on function public.rpc_set_order_realised_pnl(uuid, numeric),
  public.rpc_set_card_estimated_pnl(uuid, numeric)
  from public, anon, authenticated;
grant execute on function public.rpc_set_order_realised_pnl(uuid, numeric),
  public.rpc_set_card_estimated_pnl(uuid, numeric)
  to service_role;

commit;
