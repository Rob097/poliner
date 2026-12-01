-- Raise pg_net timeout for the notifications cron: cold starts exceed the 5s default.
do $do$
declare
  v_id  bigint;
  v_old text;
  v_new text;
begin
  select jobid, command into v_id, v_old
  from cron.job where jobname = 'poliner-notifications';

  if v_id is null or v_old like '%timeout_milliseconds%' then
    return;
  end if;

  v_new := regexp_replace(v_old, $re$('\{\}'::jsonb)\s*\)$re$, $r$\1, timeout_milliseconds := 20000)$r$);
  if v_new = v_old then
    raise exception 'poliner-notifications: http_post body pattern not found';
  end if;

  perform cron.alter_job(job_id := v_id, command := v_new);
end
$do$;
