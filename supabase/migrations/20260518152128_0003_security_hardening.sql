-- Fix set_updated_at: definisci search_path esplicitamente
create or replace function public.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- Le seguenti funzioni SECURITY DEFINER vengono chiamate solo internamente
-- (handle_new_user via trigger on_auth_user_created, is_my_pollaio via policy RLS).
-- Non c'è motivo di esporle come RPC HTTP. Revoco l'EXECUTE da anon e authenticated.

revoke execute on function public.handle_new_user() from anon, authenticated, public;
revoke execute on function public.is_my_pollaio(uuid) from anon, authenticated, public;

-- Il trigger su auth.users è di proprietà di postgres / service_role, quindi
-- handle_new_user può comunque essere chiamato in quel contesto.
-- is_my_pollaio è SECURITY DEFINER, quindi le policy che la chiamano funzionano
-- a prescindere dai permessi del chiamante.;
