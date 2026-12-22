begin;

-- The dashboard needs to read the flag it is already allowed to change.
create or replace function public.rpc_get_safety_checks()
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_enabled boolean;
begin
  perform app_private.assert_owner_or_worker();
  select flags.safety_checks_enabled
    into v_enabled
    from public.bot_flags as flags
   where flags.singleton;
  return coalesce(v_enabled, false);
end;
$$;

-- A null retention disables purging for that record type. Only records that
-- belong to finished cards are removed; open and unreconciled trades are kept.
create or replace function public.rpc_purge_expired_records(
  p_environment text,
  p_audit_log_days integer default null,
  p_approvals_days integer default null,
  p_execution_intents_days integer default null,
  p_expired_cards_days integer default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_now timestamptz := pg_catalog.clock_timestamp();
  v_approvals integer := 0;
  v_intents integer := 0;
  v_cards integer := 0;
  v_audit integer := 0;
  v_card_ids uuid[];
  v_result jsonb;
begin
  perform app_private.assert_worker();
  if p_environment is null or p_environment not in ('demo', 'live') then
    raise exception 'Unknown trading environment' using errcode = '22023';
  end if;
  if least(
    p_audit_log_days,
    p_approvals_days,
    p_execution_intents_days,
    p_expired_cards_days
  ) < 1 then
    raise exception 'Retention must be at least one day' using errcode = '22023';
  end if;

  if p_approvals_days is not null then
    delete from public.approvals as approval
     using public.trade_cards as card
     where card.id = approval.card_id
       and card.environment = p_environment
       and card.status in ('rejected', 'expired', 'closed', 'failed')
       and coalesce(approval.used_at, approval.expires_at)
             < v_now - pg_catalog.make_interval(days => p_approvals_days);
    get diagnostics v_approvals = row_count;
  end if;

  if p_execution_intents_days is not null then
    delete from public.execution_intents as intent
     using public.trade_cards as card
     where card.id = intent.card_id
       and card.environment = p_environment
       and card.status in ('rejected', 'expired', 'closed', 'failed')
       and intent.status in ('submitted', 'rejected')
       and intent.updated_at
             < v_now - pg_catalog.make_interval(days => p_execution_intents_days);
    get diagnostics v_intents = row_count;
  end if;

  if p_expired_cards_days is not null then
    select coalesce(pg_catalog.array_agg(card.id), '{}')
      into v_card_ids
      from public.trade_cards as card
     where card.environment = p_environment
       and card.status = 'expired'
       and card.updated_at
             < v_now - pg_catalog.make_interval(days => p_expired_cards_days)
       and not exists (
         select 1 from public.orders as order_row
          where order_row.card_id = card.id
       )
       and not exists (
         select 1 from public.execution_intents as intent
          where intent.card_id = card.id
       );

    -- Keep the audit history, but release its reference to the purged card.
    update public.audit_log as event
       set details = event.details
             || pg_catalog.jsonb_build_object('purged_card_id', event.card_id),
           card_id = null
     where event.card_id = any (v_card_ids);

    -- Approvals of a purged card are removed by the foreign-key cascade.
    delete from public.trade_cards as card
     where card.id = any (v_card_ids);
    get diagnostics v_cards = row_count;
  end if;

  if p_audit_log_days is not null then
    delete from public.audit_log as event
     where event.environment = p_environment
       and event.occurred_at
             < v_now - pg_catalog.make_interval(days => p_audit_log_days);
    get diagnostics v_audit = row_count;
  end if;

  v_result := pg_catalog.jsonb_build_object(
    'audit_log', v_audit,
    'approvals', v_approvals,
    'execution_intents', v_intents,
    'expired_trade_cards', v_cards
  );
  if v_audit + v_approvals + v_intents + v_cards > 0 then
    perform app_private.write_audit(
      'maintenance.records_purged', p_environment, null, v_result
    );
  end if;
  return v_result;
end;
$$;

revoke execute on function public.rpc_purge_expired_records(
  text, integer, integer, integer, integer
) from public, anon, authenticated, service_role;
grant execute on function public.rpc_purge_expired_records(
  text, integer, integer, integer, integer
) to service_role;

commit;
