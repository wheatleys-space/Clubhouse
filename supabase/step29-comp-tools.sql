-- ---------- Step 29: invite resets, the course library, private photos, and "Add to Manly Masters" ----------
-- 1. A comp's invite code can be reset, and only its current code works. Only the comp's admin
--    (or whoever made it) can change its name, code or history. Everyone else can only add or
--    remove themselves.
-- 2. Course library: search every comp's courses by name (course details only: par, stroke index,
--    rating and slope). Nothing else about other comps is shared.
-- 3. Photos are private. New photos are filed under their comp and only that comp's members (and
--    owners) can see them. Older photos (filed before this step) keep working as they did.
-- 4. Manly Masters admins can add someone who came in through another comp to Manly Masters.

-- ---------- 4. Add to Manly Masters ----------
alter table public.allowed_users add column if not exists in_main boolean;

create or replace function public.ch_main_ok() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare em text := lower(coalesce(auth.jwt() ->> 'email', '')); rq record;
begin
  if public.is_owner() then return true; end if;
  if not public.is_allowed() then return false; end if;
  if exists (select 1 from public.docs where collection = 'members' and id = auth.uid()::text) then return true; end if;
  if exists (select 1 from public.allowed_users where email = em and (player_id is not null or coalesce(in_main, false))) then return true; end if;
  if exists (select 1 from public.docs where collection = 'comps' and id = 'main' and coalesce(data -> 'members', '{}'::jsonb) ? auth.uid()::text) then return true; end if;
  select comp, intent into rq from public.access_requests where email = em;
  if found and ((rq.comp is not null and rq.comp <> 'main') or rq.intent = 'new') then return false; end if;
  return true;
end $$;

-- The full list, now saying who isn't in Manly Masters yet and which comp they came from.
create or replace function public.access_overview() returns json
language plpgsql stable security definer set search_path = public as $$
declare own boolean := public.is_owner();
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at, 'comp', comp, 'intent', intent) order by created_at)
                           from public.access_requests where status = 'pending' and (own or coalesce(comp, '') in ('', 'main'))), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', a.email, 'owner', a.is_owner, 'name', coalesce(r.name, a.note), 'player', a.player_id,
        'outside', (not a.is_owner and not coalesce(a.in_main, false) and a.player_id is null and r.email is not null
                    and ((r.comp is not null and r.comp <> 'main') or r.intent = 'new')
                    and not exists (select 1 from auth.users u join public.docs m on m.collection = 'members' and m.id = u.id::text where lower(u.email) = a.email)),
        'from', case when r.comp is null and r.intent = 'new' then 'their own group'
                     else (select c.data ->> 'name' from public.docs c where c.collection = 'comps' and c.id = r.comp and r.comp <> 'main') end)
        order by a.is_owner desc, a.email)
      from public.allowed_users a left join public.access_requests r on r.email = a.email), '[]'::json)
  );
end $$;

create or replace function public.access_main(p_email text, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  update public.allowed_users set in_main = case when p_on then true else null end where email = lower(p_email);
end $$;
revoke all on function public.access_main(text, boolean) from public, anon;
grant execute on function public.access_main(text, boolean) to authenticated;

-- ---------- 1. Invite codes ----------
-- Only a comp's current code joins it. (Comps whose code was never changed still use their id.)
create or replace function public.comp_join(p_code text) returns json
language plpgsql security definer set search_path = public as $$
declare c record; code text := lower(trim(coalesce(p_code, '')));
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if code !~ '^[a-z0-9]{1,24}$' then raise exception 'No comp with that code'; end if;
  select id, data into c from public.docs where collection = 'comps' and id <> 'main' and coalesce(nullif(data ->> 'code', ''), id) = code limit 1;
  if not found then raise exception 'No comp with that code'; end if;
  update public.docs set data = jsonb_set(data, '{members}', coalesce(data -> 'members', '{}'::jsonb) || jsonb_build_object(auth.uid()::text, true)), updated_at = now()
   where collection = 'comps' and id = c.id;
  return json_build_object('id', c.id, 'name', c.data ->> 'name');
end $$;

create or replace function public.comps_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare me text; od jsonb; nd jsonb; k text;
begin
  if coalesce(new.collection, old.collection) <> 'comps' then return coalesce(new, old); end if;
  if auth.uid() is null or public.is_owner() then return coalesce(new, old); end if;
  me := auth.uid()::text;
  if tg_op = 'DELETE' then perform public.ch_deny('Only an owner can delete a comp.'); return null; end if;
  if tg_op = 'INSERT' then
    select data into od from public.docs where collection = 'comps' and id = new.id;
    if not found then
      if new.id = 'main' and public.can_manage_access() then return new; end if;
      if new.id <> 'main' and new.data ->> 'createdBy' = me then return new; end if;
      perform public.ch_deny('You can only start a comp as yourself.'); return null;
    end if;
  else
    od := old.data;
  end if;
  nd := new.data;
  if (nd ->> 'createdBy') is distinct from (od ->> 'createdBy') then perform public.ch_deny('Only an owner can change who made a comp.'); return null; end if;
  if public.ch_comp_manager(new.id) then return new; end if;
  if (od - 'members') is distinct from (nd - 'members') then perform public.ch_deny('Only the comp''s admin can change its name, code or history.'); return null; end if;
  for k in select jsonb_object_keys(coalesce(od -> 'members', '{}'::jsonb) || coalesce(nd -> 'members', '{}'::jsonb)) loop
    if k <> me and (od -> 'members' -> k) is distinct from (nd -> 'members' -> k) then perform public.ch_deny('You can only add or remove yourself.'); return null; end if;
  end loop;
  return new;
end $$;
drop trigger if exists comps_guard on public.docs;
create trigger comps_guard before insert or update or delete on public.docs
  for each row execute function public.comps_guard();

-- ---------- 2. Course library ----------
-- Every word typed must appear somewhere in the course name (any case).
create or replace function public.course_library(p_q text) returns json
language plpgsql stable security definer set search_path = public as $$
declare q text := lower(trim(coalesce(p_q, '')));
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if length(q) < 2 then return '[]'::json; end if;
  return coalesce((select json_agg(x order by x.name) from (
    select * from (
      select distinct on (lower(trim(data ->> 'name'))) trim(data ->> 'name') as name, data -> 'rating' as rating, data -> 'slope' as slope, data -> 'par' as par, data -> 'si' as si
        from public.docs
       where collection ~ '^(c_[a-z0-9]+_)?courses$'
         and jsonb_typeof(data -> 'par') = 'array' and coalesce(trim(data ->> 'name'), '') <> ''
         and not exists (select 1 from unnest(string_to_array(q, ' ')) w where w <> '' and position(w in lower(data ->> 'name')) = 0)
       order by lower(trim(data ->> 'name')), updated_at desc) d
    order by d.name limit 25) x), '[]'::json);
end $$;
revoke all on function public.course_library(text) from public, anon;
grant execute on function public.course_library(text) to authenticated;

-- ---------- 3. Private photos ----------
-- c/main/... = Manly Masters, c/<id>/... = that comp. Anything older is shared, as before.
create or replace function public.ch_blob_scope(p_name text) returns text
language sql immutable as $$
  select case
    when p_name ~ '^c/main/' then ''
    when p_name ~ '^c/[a-z0-9]+/' then 'c_' || substring(p_name from '^c/([a-z0-9]+)/') || '_'
    else '*'
  end $$;

update storage.buckets set public = false where id = 'clubhouse';
drop policy if exists clubhouse_upload on storage.objects;
drop policy if exists clubhouse_read on storage.objects;
create policy clubhouse_read on storage.objects for select to authenticated using (
  bucket_id = 'clubhouse' and ((select public.is_owner()) or ((select public.is_allowed())
    and public.ch_blob_scope(name) = any ((select public.ch_my_scopes())::text[]))));
create policy clubhouse_upload on storage.objects for insert to authenticated with check (
  bucket_id = 'clubhouse' and name ~ '^c/[a-z0-9]+/' and ((select public.is_owner()) or ((select public.is_allowed())
    and public.ch_blob_scope(name) = any ((select public.ch_my_scopes())::text[]))));
