-- ---------- Step 26: plans and trip passes (owners only) ----------
-- Each comp's plan (free or paid, and the price) and which trip passes are paid live in
-- the "billing" collection. Everyone signed in can read it, so the app knows what's
-- unlocked, but only an owner (or a server job) can change it.
create or replace function public.billing_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.collection, old.collection) <> 'billing' then return coalesce(new, old); end if;
  if auth.uid() is null or public.is_owner() then return coalesce(new, old); end if;
  perform public.ch_deny('Only an owner can change plans and trip passes.');
  return null;
end $$;

drop trigger if exists billing_guard on public.docs;
create trigger billing_guard before insert or update or delete on public.docs
  for each row execute function public.billing_guard();

-- Restoring Manly Masters (or any one comp) never touches plans and passes. Only
-- "Everything" does.
create or replace function public.restore_in_scope(p_coll text, p_scope text) returns boolean
language sql immutable as $$
  select case
    when p_coll ~ '^(c_[a-z0-9]+_)?t_' then false            -- Test mode copies
    when p_scope = 'all' then true
    when p_scope = '' then p_coll !~ '^c_' and p_coll not in ('comps', 'billing')
    else left(p_coll, length(p_scope)) = p_scope
  end $$;
