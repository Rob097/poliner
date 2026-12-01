-- POLINER — pg_cron jobs every 5 minutes + history cleanup
--
-- Log Ingestion (Free plan) went over quota: poliner-notifications ran every
-- minute, about 1,440 edge function calls per day, each with many REST calls.
-- cron-notifications no longer depends on the cadence (a notification is sent
-- on the first run after its time and only once), so both jobs can run every
-- 5 minutes. cron.job_run_details also grew without limit: a daily job keeps
-- only the last 2 days.
--
-- Apply AFTER deploying the cron-notifications version that is
-- cadence-independent: with the old version, a 5 minute cadence loses the
-- notifications that need an exact minute (meteo, sunset).
--
-- Idempotent. The command of poliner-notifications (with the Vault secret) is
-- not touched here: only its schedule changes. To create that job from
-- scratch use scripts/setup-pg-cron.sql.

do $$
declare
  v_jobid bigint;
begin
  if not exists (select 1 from pg_extension where extname = 'pg_cron') then
    raise notice 'pg_cron is not installed: nothing to do';
    return;
  end if;

  select jobid into v_jobid
  from cron.job
  where jobname = 'poliner-notifications';

  if v_jobid is null then
    raise notice 'poliner-notifications not found: create it with scripts/setup-pg-cron.sql';
  else
    perform cron.alter_job(v_jobid, schedule := '*/5 * * * *');
  end if;

  -- cron.schedule() with a job name updates the job if it already exists.
  perform cron.schedule(
    'poliner-porta-automatica',
    '*/5 * * * *',
    'select public.registra_porte_automatiche()'
  );

  perform cron.schedule(
    'cleanup-cron-history',
    '17 3 * * *',
    $cmd$delete from cron.job_run_details where end_time < now() - interval '2 days'$cmd$
  );
end $$;
