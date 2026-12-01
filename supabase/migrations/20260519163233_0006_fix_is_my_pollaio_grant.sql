-- Restore EXECUTE su is_my_pollaio() per authenticated.
-- Le policy RLS la chiamano internamente: senza EXECUTE ogni operazione che
-- la usa restituisce 403.
-- L'advisory che ho seguito in 0003 era troppo aggressivo: anche se la
-- funzione è esposta come RPC, è SECURITY DEFINER e ritorna solo true/false,
-- quindi non c'è rischio reale.

grant execute on function public.is_my_pollaio(uuid) to authenticated;;
