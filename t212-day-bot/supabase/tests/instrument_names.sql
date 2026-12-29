create extension if not exists pgtap with schema extensions;

begin;
select extensions.plan(8);

insert into public.trade_cards (
  id, ticker, side, quantity, reference_price, entry_type, max_loss_gbp,
  setup_name, environment, fingerprint
) values (
  '00000000-0000-4000-8000-000000000101', 'ZZNAME', 'buy', 1, 100,
  'market', 0, 'instrument-name-test', 'demo', repeat('a', 64)
);
insert into public.watchlist (ticker, enabled) values ('ZZNAME', false)
on conflict (ticker) do update set enabled = false;

set local role service_role;
select pg_catalog.set_config('request.jwt.claim.role', 'service_role', true);
select pg_catalog.set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.rpc_configure_owner_email('owner@example.com', 'demo');
select public.rpc_sync_supported_tickers(
  'demo', '[{"symbol":"ZZNAME","ticker":"ZZNAME_US_EQ","name":"Example Inc."}]'
);
reset role;

select extensions.is(
  (select instrument_name from public.trade_cards where id = '00000000-0000-4000-8000-000000000101'),
  'Example Inc.', 'sync backfills an existing card'
);

insert into public.trade_cards (
  id, ticker, side, quantity, reference_price, entry_type, max_loss_gbp,
  setup_name, environment, fingerprint
) values
  ('00000000-0000-4000-8000-000000000102', 'ZZNAME', 'sell', 1, 100,
   'market', 0, 'instrument-name-test-sell', 'demo', repeat('a', 64)),
  ('00000000-0000-4000-8000-000000000103', 'ZZNAME', 'sell', 1, 100,
   'market', 0, 'instrument-name-test-live', 'live', repeat('a', 64));
select extensions.is(
  (select instrument_name from public.trade_cards where id = '00000000-0000-4000-8000-000000000102'),
  'Example Inc.', 'a new card snapshots the broker name'
);
select extensions.is(
  (select instrument_name from public.trade_cards where id = '00000000-0000-4000-8000-000000000103'),
  null::text, 'names do not cross environments'
);

set local role service_role;
select public.rpc_sync_supported_tickers(
  'demo', '[{"symbol":"ZZNAME","ticker":"ZZNAME_US_EQ","name":"Renamed Inc."}]'
);
reset role;
select extensions.is(
  (select instrument_name from public.trade_cards where id = '00000000-0000-4000-8000-000000000102'),
  'Example Inc.', 'a later sync does not change a saved card name'
);
select extensions.ok(
  not pg_catalog.has_function_privilege('anon', 'public.rpc_get_watchlist_instrument_names(text)', 'EXECUTE'),
  'anonymous users cannot read watchlist names'
);

set local role authenticated;
select pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
select pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","email":"owner@example.com"}', true);
select extensions.is(
  (select instrument_name from public.rpc_get_watchlist_instrument_names('demo') where ticker = 'ZZNAME'),
  'Renamed Inc.', 'owner can read the current name for a disabled watchlist ticker'
);
select extensions.throws_ok(
  $$select * from public.rpc_get_watchlist_instrument_names('invalid')$$,
  '22023', 'Unknown trading environment', 'invalid environments are rejected'
);
select pg_catalog.set_config('request.jwt.claims', '{"role":"authenticated","email":"other@example.com"}', true);
select extensions.throws_ok(
  $$select * from public.rpc_get_watchlist_instrument_names('demo')$$,
  '42501', 'Only OWNER_EMAIL may perform this action', 'other users cannot read watchlist names'
);
select * from extensions.finish();
rollback;
