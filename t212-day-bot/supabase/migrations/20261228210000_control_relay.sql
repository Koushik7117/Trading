begin;

create table app_private.control_relay_requests (
  id uuid primary key default pg_catalog.gen_random_uuid(),
  owner_id uuid not null,
  owner_email text not null,
  environment text not null check (environment in ('demo', 'live')),
  operation text not null check (operation in (
    'get_config', 'save_config', 'get_worker', 'start', 'stop', 'restart'
  )),
  payload jsonb not null,
  state text not null default 'pending' check (state in ('pending', 'claimed', 'done')),
  response jsonb,
  created_at timestamptz not null default pg_catalog.now(),
  expires_at timestamptz not null default (pg_catalog.now() + interval '20 seconds')
);

create table app_private.control_relay_leases (
  environment text primary key check (environment in ('demo', 'live')),
  instance_id uuid not null,
  expires_at timestamptz not null
);

create index control_relay_pending_idx
  on app_private.control_relay_requests (environment, created_at)
  where state = 'pending';
create index control_relay_created_idx
  on app_private.control_relay_requests (created_at);

revoke all on app_private.control_relay_requests, app_private.control_relay_leases
  from public, anon, authenticated, service_role;

create function public.rpc_control_relay_submit(
  p_environment text, p_operation text, p_payload jsonb
)
returns uuid
language plpgsql security definer set search_path = ''
as $$
declare
  v_id uuid;
begin
  perform app_private.assert_owner();
  if auth.uid() is null or p_environment not in ('demo', 'live')
     or p_environment is null
     or p_operation not in ('get_config', 'save_config', 'get_worker', 'start', 'stop', 'restart')
     or p_operation is null or pg_catalog.jsonb_typeof(p_payload) is distinct from 'object'
     or pg_catalog.octet_length(p_payload::text) > 65536 then
    raise exception 'Invalid control relay request' using errcode = '22023';
  end if;
  delete from app_private.control_relay_requests
    where created_at < pg_catalog.now() - interval '10 minutes';
  if (select pg_catalog.count(*) from app_private.control_relay_requests
      where owner_id = auth.uid() and state = 'pending'
        and expires_at > pg_catalog.now()) >= 10 then
    raise exception 'Too many pending control requests' using errcode = '54000';
  end if;
  insert into app_private.control_relay_requests (owner_id, owner_email, environment, operation, payload)
    values (auth.uid(), pg_catalog.lower(auth.jwt() ->> 'email'), p_environment, p_operation, p_payload)
    returning id into v_id;
  return v_id;
end;
$$;

create function public.rpc_control_relay_result(p_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_request app_private.control_relay_requests%rowtype;
begin
  perform app_private.assert_owner();
  select * into v_request from app_private.control_relay_requests
    where id = p_id and owner_id = auth.uid();
  if not found then
    raise exception 'Control request not found' using errcode = '22023';
  end if;
  return pg_catalog.jsonb_build_object(
    'state', v_request.state, 'response', v_request.response,
    'expired', v_request.expires_at <= pg_catalog.now()
  );
end;
$$;

create function public.rpc_control_relay_claim(p_environment text, p_instance_id uuid)
returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  v_lease uuid;
  v_request app_private.control_relay_requests%rowtype;
begin
  perform app_private.assert_worker();
  if p_environment not in ('demo', 'live') or p_environment is null or p_instance_id is null then
    raise exception 'Invalid control relay instance' using errcode = '22023';
  end if;
  insert into app_private.control_relay_leases as lease (environment, instance_id, expires_at)
    values (p_environment, p_instance_id, pg_catalog.now() + interval '30 seconds')
  on conflict (environment) do update
    set instance_id = excluded.instance_id, expires_at = excluded.expires_at
    where lease.instance_id = excluded.instance_id
       or lease.expires_at <= pg_catalog.now()
  returning instance_id into v_lease;
  if v_lease is null then
    return pg_catalog.jsonb_build_object('lease', false);
  end if;
  delete from app_private.control_relay_requests
    where created_at < pg_catalog.now() - interval '10 minutes';
  select * into v_request from app_private.control_relay_requests
    where environment = p_environment and state = 'pending'
      and expires_at > pg_catalog.now()
      and owner_email = (select pg_catalog.lower(owner_email)
                         from public.bot_flags where singleton)
    order by created_at
    limit 1 for update skip locked;
  if not found then
    return pg_catalog.jsonb_build_object('lease', true);
  end if;
  update app_private.control_relay_requests set state = 'claimed' where id = v_request.id;
  return pg_catalog.jsonb_build_object(
    'lease', true, 'id', v_request.id, 'operation', v_request.operation,
    'payload', v_request.payload, 'expires_at', v_request.expires_at
  );
end;
$$;

create function public.rpc_control_relay_finish(p_id uuid, p_response jsonb)
returns boolean
language plpgsql security definer set search_path = ''
as $$
begin
  perform app_private.assert_worker();
  if pg_catalog.jsonb_typeof(p_response) is distinct from 'object'
     or pg_catalog.octet_length(p_response::text) > 262144 then
    raise exception 'Invalid control relay response' using errcode = '22023';
  end if;
  update app_private.control_relay_requests set state = 'done', response = p_response
    where id = p_id and state = 'claimed';
  return found;
end;
$$;

revoke all on function public.rpc_control_relay_submit(text, text, jsonb),
  public.rpc_control_relay_result(uuid), public.rpc_control_relay_claim(text, uuid),
  public.rpc_control_relay_finish(uuid, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.rpc_control_relay_submit(text, text, jsonb),
  public.rpc_control_relay_result(uuid) to authenticated;
grant execute on function public.rpc_control_relay_claim(text, uuid),
  public.rpc_control_relay_finish(uuid, jsonb) to service_role;

commit;
