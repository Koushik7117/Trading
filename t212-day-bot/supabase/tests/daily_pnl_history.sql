create extension if not exists pgtap with schema extensions;

begin;
select extensions.plan(5);

select extensions.ok(
  not pg_catalog.has_function_privilege(
    'anon', 'public.rpc_get_daily_pnl_history(text,date,date)', 'EXECUTE'
  ),
  'anonymous users cannot read P&L history'
);

insert into public.day_state (trade_date, environment, starting_equity_gbp, daily_pnl_gbp)
values
  ('2200-01-01', 'demo', 1000, 10),
  ('2200-01-02', 'demo', 1000, -5),
  ('2200-01-01', 'live', 1000, 99)
on conflict (trade_date, environment) do update
  set daily_pnl_gbp = excluded.daily_pnl_gbp;

set local role service_role;
select pg_catalog.set_config('request.jwt.claim.role', 'service_role', true);
select pg_catalog.set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.rpc_configure_owner_email('owner@example.com', 'demo');

set local role authenticated;
select pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
select pg_catalog.set_config(
  'request.jwt.claims', '{"role":"authenticated","email":"owner@example.com"}', true
);
select extensions.is(
  (select count(*) from public.rpc_get_daily_pnl_history('demo', '2200-01-01', '2200-01-01')),
  1::bigint,
  'the owner sees only records in the requested date and environment'
);
select extensions.is(
  (select daily_pnl_gbp from public.rpc_get_daily_pnl_history('demo', '2200-01-01', '2200-01-01')),
  10::numeric,
  'the requested environment supplies the stored P&L value'
);
select extensions.throws_ok(
  $$select * from public.rpc_get_daily_pnl_history('demo', '2200-01-01', '2200-04-01')$$,
  '22023', 'Invalid P&L history request',
  'ranges longer than 90 days are rejected'
);
select pg_catalog.set_config(
  'request.jwt.claims', '{"role":"authenticated","email":"other@example.com"}', true
);
select extensions.throws_ok(
  $$select * from public.rpc_get_daily_pnl_history('demo', '2200-01-01', '2200-01-01')$$,
  '42501', 'Only OWNER_EMAIL may perform this action',
  'a non-owner cannot read P&L history'
);
select * from extensions.finish();
rollback;
