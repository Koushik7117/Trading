begin;

grant execute on function public.rpc_get_day_state_for_environment(date, text)
  to authenticated, service_role;

commit;
