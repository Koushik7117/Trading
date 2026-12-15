create extension if not exists pgtap with schema extensions;

begin;

select extensions.plan(11);

select extensions.ok(
  (
    select pg_catalog.count(*) = 7 and pg_catalog.bool_and(item.relrowsecurity)
      from pg_catalog.pg_class as item
      join pg_catalog.pg_namespace as schema on schema.oid = item.relnamespace
     where schema.nspname = 'public'
       and item.relname = any (
         array[
           'watchlist',
           'trade_cards',
           'approvals',
           'orders',
           'day_state',
           'bot_flags',
           'audit_log'
         ]
       )
  ),
  'RLS is enabled on every application table'
);

select extensions.ok(
  not exists (
    select 1
      from pg_catalog.pg_class as item
      join pg_catalog.pg_namespace as schema on schema.oid = item.relnamespace
      cross join (values ('anon'), ('authenticated')) as role_name(name)
     where schema.nspname = 'public'
       and item.relname = any (
         array[
           'watchlist',
           'trade_cards',
           'approvals',
           'orders',
           'day_state',
           'bot_flags',
           'audit_log'
         ]
       )
       and pg_catalog.has_table_privilege(role_name.name, item.oid, 'SELECT')
  ),
  'anon and authenticated cannot directly read application tables'
);

select extensions.ok(
  not exists (
    select 1
      from pg_catalog.pg_class as item
      join pg_catalog.pg_namespace as schema on schema.oid = item.relnamespace
      cross join (values ('anon'), ('authenticated')) as role_name(name)
     where schema.nspname = 'public'
       and item.relname = any (
         array[
           'watchlist',
           'trade_cards',
           'approvals',
           'orders',
           'day_state',
           'bot_flags',
           'audit_log'
         ]
       )
       and (
         pg_catalog.has_table_privilege(role_name.name, item.oid, 'INSERT')
         or pg_catalog.has_table_privilege(role_name.name, item.oid, 'UPDATE')
         or pg_catalog.has_table_privilege(role_name.name, item.oid, 'DELETE')
       )
  ),
  'anon and authenticated cannot directly write application tables'
);

select extensions.ok(
  not exists (
    select 1
      from pg_catalog.pg_policies as policy
     where policy.schemaname = 'public'
       and policy.tablename = any (
         array[
           'watchlist',
           'trade_cards',
           'approvals',
           'orders',
           'day_state',
           'bot_flags',
           'audit_log'
         ]
       )
       and ('anon' = any (policy.roles) or 'public' = any (policy.roles))
  ),
  'no application table has an anon or public RLS policy'
);

select extensions.ok(
  not pg_catalog.has_function_privilege(
    'anon',
    'public.rpc_decide_card(uuid,text,text)',
    'EXECUTE'
  ),
  'anon cannot execute the approval RPC'
);

create temporary table phase1_test_cards (
  label text primary key,
  card_id uuid not null,
  raw_token text not null
) on commit drop;
grant select, insert on table pg_temp.phase1_test_cards to service_role, authenticated;

set local role service_role;
select pg_catalog.set_config('request.jwt.claim.role', 'service_role', true);
select pg_catalog.set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.rpc_configure_owner_email('owner@example.com', 'demo');

insert into pg_temp.phase1_test_cards (label, card_id, raw_token)
values (
  'expired',
  public.rpc_create_trade_card(
    p_ticker => 'AAPL',
    p_side => 'buy',
    p_quantity => 1,
    p_reference_price => 200,
    p_entry_type => 'limit',
    p_limit_price => 200,
    p_stop_price => 195,
    p_target_price => 205,
    p_max_loss_gbp => 5,
    p_setup_name => 'phase1-test',
    p_environment => 'demo',
    p_fingerprint => pg_catalog.repeat('a', 64)
  ),
  'expired-test-token-with-at-least-thirty-two-characters'
);

insert into pg_temp.phase1_test_cards (label, card_id, raw_token)
values (
  'single-use',
  public.rpc_create_trade_card(
    p_ticker => 'MSFT',
    p_side => 'buy',
    p_quantity => 1,
    p_reference_price => 400,
    p_entry_type => 'limit',
    p_limit_price => 400,
    p_stop_price => 390,
    p_target_price => 410,
    p_max_loss_gbp => 8,
    p_setup_name => 'phase1-test',
    p_environment => 'demo',
    p_fingerprint => pg_catalog.repeat('b', 64)
  ),
  'single-use-test-token-with-at-least-thirty-two-characters'
);

select public.rpc_mark_trade_card_notified(
  (select card_id from pg_temp.phase1_test_cards where label = 'expired'),
  (select raw_token from pg_temp.phase1_test_cards where label = 'expired'),
  1
);
select public.rpc_mark_trade_card_notified(
  (select card_id from pg_temp.phase1_test_cards where label = 'single-use'),
  (select raw_token from pg_temp.phase1_test_cards where label = 'single-use'),
  1
);
select public.rpc_log_event(
  'phase1.redaction.test',
  'demo',
  null,
  '{"nested":{"apiKey":"test-api-key","accessToken":"test-token"},"safe":"retained"}'::jsonb
);

reset role;
update public.trade_cards
   set expires_at = pg_catalog.clock_timestamp() - interval '1 second'
 where id = (select card_id from pg_temp.phase1_test_cards where label = 'expired');
update public.approvals
   set expires_at = pg_catalog.clock_timestamp() - interval '1 second'
 where card_id = (select card_id from pg_temp.phase1_test_cards where label = 'expired');

set local role authenticated;
select pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
select pg_catalog.set_config(
  'request.jwt.claims',
  '{"role":"authenticated","email":"owner@example.com"}',
  true
);

select extensions.throws_ok(
  pg_catalog.format(
    'select * from public.rpc_decide_card(%L::uuid, %L, %L)',
    (select card_id::text from pg_temp.phase1_test_cards where label = 'expired'),
    (select raw_token from pg_temp.phase1_test_cards where label = 'expired'),
    'approved'
  ),
  'P0001',
  'Trade card has expired',
  'an expired card cannot be approved'
);

select extensions.is(
  (
    select card.status
      from public.rpc_decide_card(
        (select card_id from pg_temp.phase1_test_cards where label = 'single-use'),
        (select raw_token from pg_temp.phase1_test_cards where label = 'single-use'),
        'approved'
      ) as card
  ),
  'approved',
  'the owner can approve a valid notified card'
);

select extensions.throws_ok(
  pg_catalog.format(
    'select * from public.rpc_decide_card(%L::uuid, %L, %L)',
    (select card_id::text from pg_temp.phase1_test_cards where label = 'single-use'),
    (select raw_token from pg_temp.phase1_test_cards where label = 'single-use'),
    'approved'
  ),
  'P0001',
  'Approval token has already been used',
  'an approval token cannot be used twice'
);

select pg_catalog.set_config(
  'request.jwt.claims',
  '{"role":"authenticated","email":"not-the-owner@example.com"}',
  true
);
select extensions.throws_ok(
  pg_catalog.format(
    'select * from public.rpc_get_card_for_approval(%L::uuid, %L)',
    (select card_id::text from pg_temp.phase1_test_cards where label = 'single-use'),
    (select raw_token from pg_temp.phase1_test_cards where label = 'single-use')
  ),
  '42501',
  'Only OWNER_EMAIL may perform this action',
  'a different authenticated user cannot read a card for approval'
);

reset role;

select extensions.ok(
  not exists (
    select 1
      from public.approvals as approval
      join pg_temp.phase1_test_cards as test_card on test_card.card_id = approval.card_id
     where approval.token_hash = test_card.raw_token
  )
  and exists (
    select 1
      from public.approvals as approval
      join pg_temp.phase1_test_cards as test_card on test_card.card_id = approval.card_id
     where approval.token_hash = pg_catalog.encode(
       extensions.digest(pg_catalog.convert_to(test_card.raw_token, 'UTF8'), 'sha256'),
       'hex'
     )
  ),
  'only a SHA-256 token hash is stored'
);

select extensions.ok(
  (
    select event.details #>> '{nested,apiKey}' = '[REDACTED]'
       and event.details #>> '{nested,accessToken}' = '[REDACTED]'
       and event.details ->> 'safe' = 'retained'
      from public.audit_log as event
     where event.event_type = 'phase1.redaction.test'
  ),
  'audit details redact nested credentials'
);

select * from extensions.finish();
rollback;
