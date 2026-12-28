create extension if not exists pgtap with schema extensions;

begin;
select extensions.plan(10);

select extensions.ok(
  not pg_catalog.has_function_privilege(
    'anon', 'public.rpc_control_relay_submit(text,text,jsonb)', 'EXECUTE'
  ),
  'anonymous users cannot submit commands'
);
select extensions.ok(
  not pg_catalog.has_function_privilege(
    'authenticated', 'public.rpc_control_relay_claim(text,uuid)', 'EXECUTE'
  ),
  'authenticated users cannot claim commands'
);

set local role service_role;
select pg_catalog.set_config('request.jwt.claim.role', 'service_role', true);
select pg_catalog.set_config('request.jwt.claims', '{"role":"service_role"}', true);
select public.rpc_configure_owner_email('relay-owner@example.com', 'demo');

set local role authenticated;
select pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
select pg_catalog.set_config(
  'request.jwt.claims',
  '{"role":"authenticated","email":"other@example.com","sub":"00000000-0000-0000-0000-000000000001"}',
  true
);
select extensions.throws_ok(
  $$select public.rpc_control_relay_submit('demo', 'start', '{}'::jsonb)$$,
  '42501', 'Only OWNER_EMAIL may perform this action',
  'another signed-in user cannot submit a command'
);
select pg_catalog.set_config(
  'request.jwt.claims',
  '{"role":"authenticated","email":"relay-owner@example.com","sub":"00000000-0000-0000-0000-000000000001"}',
  true
);
select extensions.throws_ok(
  $$select public.rpc_control_relay_submit('demo', 'arbitrary', '{}'::jsonb)$$,
  '22023', 'Invalid control relay request',
  'unsupported operations are rejected'
);
select pg_catalog.set_config(
  'relay.test_request',
  public.rpc_control_relay_submit('demo', 'start', '{}'::jsonb)::text,
  true
);

set local role service_role;
select pg_catalog.set_config('request.jwt.claim.role', 'service_role', true);
select pg_catalog.set_config('request.jwt.claims', '{"role":"service_role"}', true);
select pg_catalog.set_config(
  'relay.test_claim',
  public.rpc_control_relay_claim('demo', '10000000-0000-0000-0000-000000000001')::text,
  true
);
select extensions.is(
  pg_catalog.current_setting('relay.test_claim')::jsonb ->> 'id',
  pg_catalog.current_setting('relay.test_request'),
  'the control service claims the submitted request'
);
select extensions.is(
  public.rpc_control_relay_claim('demo', '10000000-0000-0000-0000-000000000002') ->> 'lease',
  'false',
  'a second control service cannot claim the active lease'
);
select extensions.ok(
  not (public.rpc_control_relay_claim('demo', '10000000-0000-0000-0000-000000000001') ? 'id'),
  'a claimed command is not delivered twice'
);
select extensions.ok(
  public.rpc_control_relay_finish(
    pg_catalog.current_setting('relay.test_request')::uuid,
    '{"status":202,"body":{"state":"starting"}}'::jsonb
  ),
  'the control service can record a result'
);

set local role authenticated;
select pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
select pg_catalog.set_config(
  'request.jwt.claims',
  '{"role":"authenticated","email":"relay-owner@example.com","sub":"00000000-0000-0000-0000-000000000001"}',
  true
);
select extensions.is(
  public.rpc_control_relay_result(pg_catalog.current_setting('relay.test_request')::uuid)
    -> 'response' -> 'body' ->> 'state',
  'starting',
  'the submitting owner can retrieve the result'
);
select pg_catalog.set_config(
  'request.jwt.claims',
  '{"role":"authenticated","email":"relay-owner@example.com","sub":"00000000-0000-0000-0000-000000000002"}',
  true
);
select extensions.throws_ok(
  $$select public.rpc_control_relay_result(pg_catalog.current_setting('relay.test_request')::uuid)$$,
  '22023', 'Control request not found',
  'a different user id cannot retrieve the result'
);
select * from extensions.finish();
rollback;
