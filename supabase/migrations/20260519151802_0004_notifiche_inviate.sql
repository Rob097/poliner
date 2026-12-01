-- Tabella di dedup per le notifiche inviate: evita di inviare la stessa
-- notifica più volte al giorno per la stessa categoria + riferimento.
create table public.notifiche_inviate (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  categoria text not null,
  riferimento_id text not null,
  inviata_il timestamptz not null default now(),
  unique (user_id, categoria, riferimento_id)
);
create index on public.notifiche_inviate(user_id, inviata_il desc);

alter table public.notifiche_inviate enable row level security;
create policy "notifiche_select_own" on public.notifiche_inviate
  for select using (auth.uid() = user_id);
-- Insert/delete sono gestiti solo dalle Edge Functions con service_role (bypass RLS);
