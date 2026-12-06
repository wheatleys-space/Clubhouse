-- ---------- Step 28: each comp's data is private to its members ----------
-- Until now anyone signed in could read every comp's data. Now:
--   * Manly Masters (the main comp) is open to everyone already in it, as before. People who came in
--     through another comp's invite link, or to start their own group, don't see it unless a Manly
--     Masters admin links them to a player there.
--   * Any other comp is open only to the person who made it, the people who joined it, and anyone
--     its admin let in with its invite link.
--   * Its entry in "comps" and its plan in "billing" follow the same rule, so comp codes are no
--     longer visible to everyone. Joining with a code goes through comp_join().
--   * Owners see everything. Server jobs are never limited.

-- Which comp a document belongs to: '' = Manly Masters, 'c_<id>_' = another comp, '*' = shared.
create or replace function public.ch_scope(p_coll text, p_id text) returns text
language sql immutable as $$
  select case
    when p_coll ~ '^c_[a-z0-9]+_' then substring(p_coll from '^(c_[a-z0-9]+_)')
    when p_coll in ('comps', 'billing') then case when p_id = 'main' then '' else 'c_' || p_id || '_' end
    when p_coll = 'feedback' then '*'
    else ''
  end $$;

-- Can this login see Manly Masters? Yes unless they came in through another comp (or to start their
-- own) and nobody has linked them to a Manly Masters player since.
create or replace function public.ch_main_ok() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare em text := lower(coalesce(auth.jwt() ->> 'email', '')); rq record;
begin
  if public.is_owner() then return true; end if;
  if not public.is_allowed() then return false; end if;
  if exists (select 1 from public.docs where collection = 'members' and id = auth.uid()::text) then return true; end if;
  if exists (select 1 from public.allowed_users where email = em and player_id is not null) then return true; end if;
  if exists (select 1 from public.docs where collection = 'comps' and id = 'main' and coalesce(data -> 'members', '{}'::jsonb) ? auth.uid()::text) then return true; end if;
  select comp, intent into rq from public.access_requests where email = em;
  if found and ((rq.comp is not null and rq.comp <> 'main') or rq.intent = 'new') then return false; end if;
  return true;
end $$;

-- Every comp scope this login can see.
create or replace function public.ch_my_scopes() returns text[]
language plpgsql stable security definer set search_path = public as $$
declare me text := coalesce(auth.uid()::text, ''); em text := lower(coalesce(auth.jwt() ->> 'email', '')); out text[] := array['*'];
begin
  if me = '' or not public.is_allowed() then return array[]::text[]; end if;
  if public.ch_main_ok() then out := array_append(out, ''::text); end if;
  out := out || coalesce((select array_agg('c_' || c.id || '_') from public.docs c
    where c.collection = 'comps' and c.id <> 'main' and (
      c.data ->> 'createdBy' = me
      or coalesce(c.data -> 'members', '{}'::jsonb) ? me
      or exists (select 1 from public.docs m where m.collection = 'c_' || c.id || '_members' and m.id = me)
      or exists (select 1 from public.access_requests r where r.email = em and r.comp = c.id and r.status = 'approved'))), array[]::text[]);
  return out;
end $$;
revoke all on function public.ch_main_ok() from public, anon;
revoke all on function public.ch_my_scopes() from public, anon;
grant execute on function public.ch_main_ok() to authenticated;
grant execute on function public.ch_my_scopes() to authenticated;

drop policy if exists docs_read on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;
create policy docs_read on public.docs for select to authenticated using (
  (select public.is_owner()) or (
    (select public.is_allowed())
    and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])
    and (collection <> 'feedback' or left(id, 37) = auth.uid()::text || '_')));
create policy docs_insert on public.docs for insert to authenticated with check (
  (select public.is_owner()) or (
    (select public.is_allowed()) and (
      public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])
      -- Starting a new comp: its entry names you as the creator.
      or (collection = 'comps' and id <> 'main' and data ->> 'createdBy' = auth.uid()::text))));
create policy docs_update on public.docs for update to authenticated
  using ((select public.is_owner()) or ((select public.is_allowed()) and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])))
  with check ((select public.is_owner()) or ((select public.is_allowed()) and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])));
create policy docs_delete on public.docs for delete to authenticated
  using ((select public.is_owner()) or ((select public.is_allowed()) and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])));

-- Join a comp with its code (from an invite link or typed in). Not Manly Masters: that's by approval.
create or replace function public.comp_join(p_code text) returns json
language plpgsql security definer set search_path = public as $$
declare c record; code text := lower(trim(coalesce(p_code, '')));
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if code = 'main' or code !~ '^[a-z0-9]{1,24}$' then raise exception 'No comp with that code'; end if;
  select id, data into c from public.docs where collection = 'comps' and (id = code or data ->> 'code' = code) limit 1;
  if not found then raise exception 'No comp with that code'; end if;
  update public.docs set data = jsonb_set(data, '{members}', coalesce(data -> 'members', '{}'::jsonb) || jsonb_build_object(auth.uid()::text, true)), updated_at = now()
   where collection = 'comps' and id = c.id;
  return json_build_object('id', c.id, 'name', c.data ->> 'name');
end $$;
revoke all on function public.comp_join(text) from public, anon;
grant execute on function public.comp_join(text) to authenticated;

-- Tell the app whether this login can see Manly Masters, and which comp their invite was for.
create or replace function public.clubhouse_me() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'allowed', public.is_allowed(),
    'is_owner', public.is_owner(),
    'player_id', (select player_id from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))),
    'main', public.ch_main_ok(),
    'invited', (select comp from public.access_requests where email = lower(coalesce(auth.jwt() ->> 'email', '')) and status = 'approved' and comp is not null and comp <> 'main'));
$$;
revoke all on function public.clubhouse_me() from public, anon;
grant execute on function public.clubhouse_me() to authenticated;
