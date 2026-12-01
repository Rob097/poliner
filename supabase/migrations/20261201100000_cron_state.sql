-- POLINER — State for the cron-notifications edge function
--
-- The notifications cron does not depend on its cadence: every notification
-- is "due and not sent yet", with the dedup in notifiche_inviate. The hourly
-- sweep is different: it must run on the first run of each hour, whatever the
-- minute, so it needs to remember which hour it already handled.
--
-- cron_claim_slot() claims a slot atomically: it returns true only to the
-- first caller with a newer slot (the first run of the hour), false to all
-- the other runs of that hour, also when two runs overlap.
--
-- Internal table: RLS on and no policies. On purpose there is no GRANT to
-- anon/authenticated (unlike the app tables): only the edge function uses it,
-- as service_role, through cron_claim_slot().
--
-- Must be applied BEFORE deploying the cron-notifications version that calls
-- cron_claim_slot(). Idempotent.

create table if not exists public.cron_state (
  slot_name text primary key,
  last_slot timestamptz not null,
  updated_at timestamptz not null default now()
);

comment on table public.cron_state is
  'Internal state of scheduled jobs (e.g. last hour handled by the notifications sweep). Written only by cron_claim_slot().';

alter table public.cron_state enable row level security;
revoke all on public.cron_state from anon, authenticated;

create or replace function public.cron_claim_slot(p_slot_name text, p_slot timestamptz)
returns boolean
language sql
security definer
set search_path = ''
as $$
  with claimed as (
    insert into public.cron_state as s (slot_name, last_slot)
    values (p_slot_name, p_slot)
    on conflict (slot_name) do update
      set last_slot = excluded.last_slot,
          updated_at = now()
      where s.last_slot < excluded.last_slot
    returning 1
  )
  select exists (select 1 from claimed);
$$;

comment on function public.cron_claim_slot(text, timestamptz) is
  'Returns true if p_slot is newer than the last claimed slot for p_slot_name (and stores it), false otherwise.';

revoke all on function public.cron_claim_slot(text, timestamptz) from public, anon, authenticated;
grant execute on function public.cron_claim_slot(text, timestamptz) to service_role;
