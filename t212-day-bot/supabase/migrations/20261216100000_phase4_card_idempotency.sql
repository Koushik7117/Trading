begin;

alter table public.trade_cards
  add column if not exists candidate_date date;

update public.trade_cards
   set candidate_date = (created_at at time zone 'America/New_York')::date
 where candidate_date is null;

alter table public.trade_cards
  alter column candidate_date set default (
    (pg_catalog.now() at time zone 'America/New_York')::date
  ),
  alter column candidate_date set not null;

create unique index if not exists trade_cards_candidate_daily_uidx
  on public.trade_cards (environment, ticker, setup_name, candidate_date);

commit;
