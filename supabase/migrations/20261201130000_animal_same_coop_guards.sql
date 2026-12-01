-- POLINER — An animal referenced by a row must belong to that row's coop
--
-- periodi_muta.animale_id and sospensioni_uova.animale_ids did not check that
-- the animal belongs to the row's coop (pollaio_id). A foreign id could then
-- show the name of another coop's hen, e.g. in the cron notifications.
--
-- 1) periodi_muta: composite FK (animale_id, pollaio_id) -> animali(id, pollaio_id).
--    It replaces the single-column FK periodi_muta_animale_id_fkey: with both,
--    PostgREST would see two relationships periodi_muta -> animali and any
--    embedding between them would be ambiguous. ON DELETE CASCADE as before;
--    ON UPDATE CASCADE so that moving a hen to another coop moves its molt
--    history too.
-- 2) sospensioni_uova.animale_ids is a uuid[] (no FK possible): a BEFORE
--    INSERT/UPDATE trigger rejects ids of animals outside the row's coop.
--    It checks only the ids added by the statement (all of them on insert or
--    when the coop changes): an animal deleted after the suspension was created
--    must not block later edits (the app always rewrites the whole row).
--    It runs with the caller's rights: under RLS a user only sees their own
--    coops' animals, so the trigger cannot be used to probe other coops.
--
-- Existing data was checked before applying: no row breaks these rules.
-- Idempotent. Tests: tests/db/animal_same_coop_guards.sql (npm run test:db).

-- ── 1) periodi_muta ──────────────────────────────────────
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.animali'::regclass
      and conname = 'animali_id_pollaio_id_key'
  ) then
    alter table public.animali
      add constraint animali_id_pollaio_id_key unique (id, pollaio_id);
  end if;

  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.periodi_muta'::regclass
      and conname = 'periodi_muta_animale_pollaio_fkey'
  ) then
    alter table public.periodi_muta
      add constraint periodi_muta_animale_pollaio_fkey
      foreign key (animale_id, pollaio_id)
      references public.animali (id, pollaio_id)
      on update cascade
      on delete cascade;
  end if;
end $$;

alter table public.periodi_muta drop constraint if exists periodi_muta_animale_id_fkey;

create index if not exists periodi_muta_animale_pollaio_idx
  on public.periodi_muta (animale_id, pollaio_id);

-- ── 2) sospensioni_uova.animale_ids ──────────────────────
create or replace function public.sospensioni_uova_check_animali()
returns trigger
language plpgsql
set search_path = ''
as $$
declare
  v_check_all boolean := true;
  v_old_ids uuid[] := '{}';
  v_foreign uuid[];
begin
  if tg_op = 'UPDATE' then
    if new.pollaio_id = old.pollaio_id then
      v_check_all := false;
      v_old_ids := old.animale_ids;
    end if;
  end if;

  select array_agg(distinct x.id order by x.id)
  into v_foreign
  from unnest(new.animale_ids) as x(id)
  where (v_check_all or not (x.id = any (v_old_ids)))
    and not exists (
      select 1
      from public.animali a
      where a.id = x.id
        and a.pollaio_id = new.pollaio_id
    );

  if v_foreign is not null then
    raise exception using
      errcode = 'foreign_key_violation',
      message = format(
        'sospensioni_uova.animale_ids: animals %s do not belong to coop %s',
        array_to_string(v_foreign, ', '),
        new.pollaio_id
      ),
      hint = 'A suspension can only list animals of its own coop (pollaio_id).';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_sospensioni_uova_check_animali on public.sospensioni_uova;
create trigger trg_sospensioni_uova_check_animali
  before insert or update of animale_ids, pollaio_id on public.sospensioni_uova
  for each row execute function public.sospensioni_uova_check_animali();

-- Internal trigger function: not exposed as RPC.
revoke all on function public.sospensioni_uova_check_animali() from public, anon, authenticated;
