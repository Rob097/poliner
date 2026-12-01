-- Tests for supabase/migrations/20261201130000_animal_same_coop_guards.sql
-- Run with `npm run test:db` (throwaway Postgres in Docker, never production).
-- Any failed check raises an exception and psql stops with ON_ERROR_STOP.

\set QUIET on

-- ── Minimal schema, same constraint names as production ──
create role anon nologin;
create role authenticated nologin;

create table public.pollai (
  id uuid primary key default gen_random_uuid(),
  nome text not null
);
create table public.animali (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  nome text not null
);
create table public.periodi_muta (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  animale_id uuid not null,
  data_inizio date not null default current_date,
  data_fine date,
  constraint periodi_muta_animale_id_fkey
    foreign key (animale_id) references public.animali(id) on delete cascade
);
create table public.sospensioni_uova (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  data_inizio date not null default current_date,
  data_fine date not null default current_date + 7,
  tutte boolean not null default false,
  animale_ids uuid[] not null default '{}',
  motivo text not null default 'test'
);

-- Migration under test, twice: it must be idempotent.
\ir ../../supabase/migrations/20261201130000_animal_same_coop_guards.sql
\ir ../../supabase/migrations/20261201130000_animal_same_coop_guards.sql

-- ── Helpers ──────────────────────────────────────────────
create function pg_temp.expect_error(p_sql text, p_sqlstate text, p_message_like text default '%')
returns void language plpgsql as $$
begin
  begin
    execute p_sql;
  exception when others then
    if sqlstate <> p_sqlstate or sqlerrm not like p_message_like then
      raise exception 'FAIL: % -> got % "%", expected % like "%"',
        p_sql, sqlstate, sqlerrm, p_sqlstate, p_message_like;
    end if;
    return;
  end;
  raise exception 'FAIL: no error (expected %) for: %', p_sqlstate, p_sql;
end $$;

create function pg_temp.check(p_ok boolean, p_what text)
returns void language plpgsql as $$
begin
  if p_ok is distinct from true then
    raise exception 'FAIL: %', p_what;
  end if;
  raise notice 'ok - %', p_what;
end $$;

-- Coop 1 (Uno): Ada, Bea. Coop 2 (Due): Zoe.
insert into public.pollai (id, nome) values
  ('10000000-0000-0000-0000-000000000001', 'Uno'),
  ('20000000-0000-0000-0000-000000000002', 'Due');
insert into public.animali (id, pollaio_id, nome) values
  ('a0000000-0000-0000-0000-00000000000a', '10000000-0000-0000-0000-000000000001', 'Ada'),
  ('b0000000-0000-0000-0000-00000000000b', '10000000-0000-0000-0000-000000000001', 'Bea'),
  ('c0000000-0000-0000-0000-00000000000c', '20000000-0000-0000-0000-000000000002', 'Zoe');

\set QUIET off
-- ── periodi_muta ─────────────────────────────────────────
do $$
declare
  p1 constant uuid := '10000000-0000-0000-0000-000000000001';
  p2 constant uuid := '20000000-0000-0000-0000-000000000002';
  ada constant uuid := 'a0000000-0000-0000-0000-00000000000a';
  zoe constant uuid := 'c0000000-0000-0000-0000-00000000000c';
  muta uuid;
begin
  perform pg_temp.check(
    (select count(*) = 1 from pg_constraint
     where conrelid = 'public.periodi_muta'::regclass
       and confrelid = 'public.animali'::regclass and contype = 'f'),
    'periodi_muta has exactly one FK to animali (PostgREST embedding stays unambiguous)');

  insert into public.periodi_muta (pollaio_id, animale_id) values (p1, ada) returning id into muta;
  perform pg_temp.check(muta is not null, 'muta with a hen of the same coop is accepted');

  perform pg_temp.expect_error(
    format('insert into public.periodi_muta (pollaio_id, animale_id) values (%L, %L)', p1, zoe),
    '23503', '%periodi_muta_animale_pollaio_fkey%');
  perform pg_temp.check(true, 'muta with a hen of another coop is rejected');

  perform pg_temp.expect_error(
    format('update public.periodi_muta set pollaio_id = %L where id = %L', p2, muta),
    '23503', '%periodi_muta_animale_pollaio_fkey%');
  perform pg_temp.check(true, 'moving a muta to another coop without its hen is rejected');

  update public.animali set pollaio_id = p2 where id = ada;
  perform pg_temp.check(
    (select pollaio_id = p2 from public.periodi_muta where id = muta),
    'moving the hen to another coop moves its muta too (on update cascade)');
  update public.animali set pollaio_id = p1 where id = ada;

  delete from public.animali where id = ada;
  perform pg_temp.check(
    not exists (select 1 from public.periodi_muta where id = muta),
    'deleting the hen deletes its muta (on delete cascade)');
  insert into public.animali (id, pollaio_id, nome) values (ada, p1, 'Ada');
end $$;

-- ── sospensioni_uova.animale_ids ─────────────────────────
do $$
declare
  p1 constant uuid := '10000000-0000-0000-0000-000000000001';
  p2 constant uuid := '20000000-0000-0000-0000-000000000002';
  ada constant uuid := 'a0000000-0000-0000-0000-00000000000a';
  bea constant uuid := 'b0000000-0000-0000-0000-00000000000b';
  zoe constant uuid := 'c0000000-0000-0000-0000-00000000000c';
  ghost constant uuid := 'd0000000-0000-0000-0000-00000000000d';
  sosp uuid;
begin
  insert into public.sospensioni_uova (pollaio_id, animale_ids)
  values (p1, array[ada, bea]) returning id into sosp;
  perform pg_temp.check(sosp is not null, 'suspension with hens of the same coop is accepted');

  insert into public.sospensioni_uova (pollaio_id, tutte, animale_ids) values (p1, true, '{}');
  perform pg_temp.check(true, 'suspension for all hens (empty list) is accepted');

  perform pg_temp.expect_error(
    format('insert into public.sospensioni_uova (pollaio_id, animale_ids) values (%L, %L)',
           p1, array[ada, zoe]),
    '23503', format('%%animals %s do not belong to coop %s%%', zoe, p1));
  perform pg_temp.check(true, 'hen of another coop is rejected, the error names it');

  perform pg_temp.expect_error(
    format('insert into public.sospensioni_uova (pollaio_id, animale_ids) values (%L, %L)',
           p1, array[ghost]),
    '23503', format('%%%s%%', ghost));
  perform pg_temp.check(true, 'unknown animal id is rejected');

  perform pg_temp.expect_error(
    format('update public.sospensioni_uova set animale_ids = %L where id = %L',
           array[ada, bea, zoe], sosp),
    '23503', format('%%%s%%', zoe));
  perform pg_temp.check(true, 'adding a hen of another coop on update is rejected');

  perform pg_temp.expect_error(
    format('update public.sospensioni_uova set pollaio_id = %L where id = %L', p2, sosp),
    '23503', '%do not belong to coop%');
  perform pg_temp.check(true, 'moving a suspension to another coop with its hens is rejected');

  -- The app rewrites the whole row: a hen deleted later must not block edits.
  delete from public.animali where id = bea;
  update public.sospensioni_uova
  set data_fine = data_fine + 1, animale_ids = array[ada, bea], pollaio_id = p1
  where id = sosp;
  perform pg_temp.check(true, 'editing a suspension that lists a since-deleted hen still works');

  perform pg_temp.expect_error(
    format('update public.sospensioni_uova set animale_ids = %L where id = %L',
           array[ada, bea, ghost], sosp),
    '23503', format('%%%s%%', ghost));
  perform pg_temp.check(true, 'only the newly added ids are checked, and they still are');
end $$;

-- ── The trigger works for API roles without EXECUTE on its function ──
grant usage on schema public to authenticated;
grant select, insert, update on public.sospensioni_uova, public.animali to authenticated;
set role authenticated;
do $$
begin
  perform pg_temp.check(
    not has_function_privilege('public.sospensioni_uova_check_animali()', 'execute'),
    'authenticated has no EXECUTE on the trigger function');
  perform pg_temp.expect_error(
    format('insert into public.sospensioni_uova (pollaio_id, animale_ids) values (%L, %L)',
           '10000000-0000-0000-0000-000000000001'::uuid,
           array['c0000000-0000-0000-0000-00000000000c'::uuid]),
    '23503', '%do not belong to coop%');
  perform pg_temp.check(true, 'trigger still fires for authenticated (no permission error)');
end $$;
reset role;

\echo 'animal_same_coop_guards: all checks passed'
