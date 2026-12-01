-- ╔══════════════════════════════════════════════════════════╗
-- ║ Nuovo Pollaio Assistito                                  ║
-- ╚══════════════════════════════════════════════════════════╝

-- ── pollai.fase ─────────────────────────────────────────
alter table public.pollai
  add column if not exists fase text not null default 'operativo'
    check (fase in ('in_setup','operativo'));

create index if not exists pollai_fase_idx on public.pollai(fase);


-- ── progetto_clima ──────────────────────────────────────
create table if not exists public.progetto_clima (
  pollaio_id uuid primary key references public.pollai(id) on delete cascade,
  temp_min_annua numeric(4,1),
  temp_media_annua numeric(4,1),
  temp_max_annua numeric(4,1),
  precipitazioni_mm_annue numeric(6,1),
  vento_medio_kmh numeric(4,1),
  umidita_media numeric(4,1),
  zona_climatica text,
  calcolato_il timestamptz not null default now(),
  fonte text not null default 'open-meteo'
);

alter table public.progetto_clima enable row level security;

drop policy if exists "progetto_clima_select" on public.progetto_clima;
create policy "progetto_clima_select" on public.progetto_clima for select
  using (public.is_my_pollaio(pollaio_id));

drop policy if exists "progetto_clima_insert" on public.progetto_clima;
create policy "progetto_clima_insert" on public.progetto_clima for insert
  with check (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_clima_update" on public.progetto_clima;
create policy "progetto_clima_update" on public.progetto_clima for update
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_clima_delete" on public.progetto_clima;
create policy "progetto_clima_delete" on public.progetto_clima for delete
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');


-- ── progetto_decisioni ──────────────────────────────────
create table if not exists public.progetto_decisioni (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  sezione text not null,
  chiave text not null,
  valore jsonb not null,
  updated_at timestamptz not null default now(),
  unique (pollaio_id, sezione, chiave)
);
create index if not exists progetto_decisioni_pollaio_sez_idx
  on public.progetto_decisioni(pollaio_id, sezione);

drop trigger if exists trg_progetto_decisioni_updated on public.progetto_decisioni;
create trigger trg_progetto_decisioni_updated before update on public.progetto_decisioni
  for each row execute function public.set_updated_at();

alter table public.progetto_decisioni enable row level security;

drop policy if exists "progetto_decisioni_select" on public.progetto_decisioni;
create policy "progetto_decisioni_select" on public.progetto_decisioni for select
  using (public.is_my_pollaio(pollaio_id));

drop policy if exists "progetto_decisioni_insert" on public.progetto_decisioni;
create policy "progetto_decisioni_insert" on public.progetto_decisioni for insert
  with check (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_decisioni_update" on public.progetto_decisioni;
create policy "progetto_decisioni_update" on public.progetto_decisioni for update
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_decisioni_delete" on public.progetto_decisioni;
create policy "progetto_decisioni_delete" on public.progetto_decisioni for delete
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');


-- ── progetto_lista_spesa ────────────────────────────────
create table if not exists public.progetto_lista_spesa (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  voce text not null,
  quantita_target text,
  categoria text,
  generato_da_sezione text,
  note text,
  spuntato boolean not null default false,
  created_at timestamptz not null default now()
);
create index if not exists progetto_lista_spesa_pollaio_idx
  on public.progetto_lista_spesa(pollaio_id, spuntato);

alter table public.progetto_lista_spesa enable row level security;

drop policy if exists "progetto_lista_spesa_select" on public.progetto_lista_spesa;
create policy "progetto_lista_spesa_select" on public.progetto_lista_spesa for select
  using (public.is_my_pollaio(pollaio_id));

drop policy if exists "progetto_lista_spesa_insert" on public.progetto_lista_spesa;
create policy "progetto_lista_spesa_insert" on public.progetto_lista_spesa for insert
  with check (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_lista_spesa_update" on public.progetto_lista_spesa;
create policy "progetto_lista_spesa_update" on public.progetto_lista_spesa for update
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_lista_spesa_delete" on public.progetto_lista_spesa;
create policy "progetto_lista_spesa_delete" on public.progetto_lista_spesa for delete
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');


-- ── progetto_note ───────────────────────────────────────
create table if not exists public.progetto_note (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  contenuto text not null,
  foto_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists progetto_note_pollaio_idx
  on public.progetto_note(pollaio_id, created_at desc);

drop trigger if exists trg_progetto_note_updated on public.progetto_note;
create trigger trg_progetto_note_updated before update on public.progetto_note
  for each row execute function public.set_updated_at();

alter table public.progetto_note enable row level security;

drop policy if exists "progetto_note_select" on public.progetto_note;
create policy "progetto_note_select" on public.progetto_note for select
  using (public.is_my_pollaio(pollaio_id));

drop policy if exists "progetto_note_insert" on public.progetto_note;
create policy "progetto_note_insert" on public.progetto_note for insert
  with check (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_note_update" on public.progetto_note;
create policy "progetto_note_update" on public.progetto_note for update
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_note_delete" on public.progetto_note;
create policy "progetto_note_delete" on public.progetto_note for delete
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');


-- ── progetto_checklist ──────────────────────────────────
create table if not exists public.progetto_checklist (
  id uuid primary key default gen_random_uuid(),
  pollaio_id uuid not null references public.pollai(id) on delete cascade,
  voce text not null,
  ordine int not null default 0,
  generata_da_sezione text,
  spuntata boolean not null default false,
  spuntata_il timestamptz
);
create index if not exists progetto_checklist_pollaio_idx
  on public.progetto_checklist(pollaio_id, spuntata);

alter table public.progetto_checklist enable row level security;

drop policy if exists "progetto_checklist_select" on public.progetto_checklist;
create policy "progetto_checklist_select" on public.progetto_checklist for select
  using (public.is_my_pollaio(pollaio_id));

drop policy if exists "progetto_checklist_insert" on public.progetto_checklist;
create policy "progetto_checklist_insert" on public.progetto_checklist for insert
  with check (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_checklist_update" on public.progetto_checklist;
create policy "progetto_checklist_update" on public.progetto_checklist for update
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');

drop policy if exists "progetto_checklist_delete" on public.progetto_checklist;
create policy "progetto_checklist_delete" on public.progetto_checklist for delete
  using (public.is_my_pollaio(pollaio_id) and public.my_pollaio_role(pollaio_id) = 'admin');


-- ── chat_conversazioni.scope ────────────────────────────
alter table public.chat_conversazioni
  add column if not exists scope text not null default 'pollaio'
    check (scope in ('pollaio','progetto'));

create unique index if not exists chat_conv_progetto_unique
  on public.chat_conversazioni(user_id, pollaio_id)
  where scope = 'progetto';
;
