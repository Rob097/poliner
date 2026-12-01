-- Template manuale per creare o riallineare il job pg_cron di Poliner.
-- Sostituisci `__SERVICE_ROLE_KEY__` prima di eseguirlo.
-- Il job gira ogni 5 minuti: la function non dipende dalla cadenza (ogni
-- notifica parte alla prima esecuzione dopo il suo orario, una volta sola).
-- Per cambiare solo la cadenza di un job esistente usa cron.alter_job, come la
-- migration 20261201110000_cron_every_5_minutes.sql.
-- timeout_milliseconds 20000: gli avvii a freddo superano i 5 s di default di
-- pg_net (vedi 20261201120000_cron_notifications_timeout.sql).

create extension if not exists pg_cron;
create extension if not exists pg_net;

do $$
begin
  if exists (select 1 from cron.job where jobname = 'poliner-notifications') then
    perform cron.unschedule('poliner-notifications');
  end if;
end $$;

select cron.schedule(
  'poliner-notifications',
  '*/5 * * * *',
  $$
  select
    net.http_post(
      url := 'https://sispxufbdmetaszlhurk.functions.supabase.co/cron-notifications',
      headers := jsonb_build_object(
        'Content-Type', 'application/json',
        'apikey', '__SERVICE_ROLE_KEY__'
      ),
      body := '{}'::jsonb,
      timeout_milliseconds := 20000
    );
  $$
);