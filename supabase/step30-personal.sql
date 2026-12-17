-- ---------- Step 30: the Personal app's private data ----------
-- The Personal app (theclubhousegolfweekend.com/personal) keeps each golfer's virtual rounds,
-- Toptracer results and Coach chat in collections named p_<their login id>_..., which only that
-- golfer (and owners) can read or change. Nothing else changes. Safe to run again.

create or replace function public.ch_scope(p_coll text, p_id text) returns text
language sql immutable as $$
  select case
    when p_coll ~ '^p_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}_' then substring(p_coll from '^(p_[0-9a-f-]{36}_)')
    when p_coll ~ '^c_[a-z0-9]+_' then substring(p_coll from '^(c_[a-z0-9]+_)')
    when p_coll in ('comps', 'billing') then case when p_id = 'main' then '' else 'c_' || p_id || '_' end
    when p_coll = 'feedback' then '*'
    else ''
  end $$;

create or replace function public.ch_my_scopes() returns text[]
language plpgsql stable security definer set search_path = public as $$
declare me text := coalesce(auth.uid()::text, ''); em text := lower(coalesce(auth.jwt() ->> 'email', '')); out text[] := array['*'];
begin
  if me = '' or not public.is_allowed() then return array[]::text[]; end if;
  if public.ch_main_ok() then out := array_append(out, ''::text); end if;
  -- Your own Personal app data (theclubhousegolfweekend.com/personal)
  out := array_append(out, 'p_' || me || '_');
  out := out || coalesce((select array_agg('c_' || c.id || '_') from public.docs c
    where c.collection = 'comps' and c.id <> 'main' and (
      c.data ->> 'createdBy' = me
      or coalesce(c.data -> 'members', '{}'::jsonb) ? me
      or exists (select 1 from public.docs m where m.collection = 'c_' || c.id || '_members' and m.id = me)
      or exists (select 1 from public.access_requests r where r.email = em and r.comp = c.id and r.status = 'approved'))), array[]::text[]);
  return out;
end $$;
revoke all on function public.ch_my_scopes() from public, anon;
grant execute on function public.ch_my_scopes() to authenticated;
