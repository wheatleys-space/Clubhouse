-- Step 48 (safe to run again): golfers copied in from another comp join automatically too.
-- The Clubhouse doesn't keep emails on players: a golfer signs in through the link between their login
-- and their player in a comp. So as well as email, comp_link_known now finds a golfer's login through:
--   1. the player quick add copied them from (saved on the player as src = 'comp:player'), or
--   2. failing that, a golfer with exactly the same full name, linked to one login, in another comp.
-- Both only look in comps the admin running it is a member of. Nobody gets new access to the Clubhouse.

create or replace function public.comp_link_known(p_comp text) returns json
language plpgsql security definer set search_path = public, auth as $$
declare pre text; r record; u text; n int := 0; cur text; scopes text[]; sc text; sp text; spid text; k int;
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if coalesce(p_comp, '') in ('', 'main') or p_comp !~ '^[a-z0-9]{1,24}$' then return json_build_object('linked', 0); end if;
  if not (public.is_owner() or public.ch_comp_manager(p_comp)) then raise exception 'Only this comp''s admin can do this' using errcode = '42501'; end if;
  pre := 'c_' || p_comp || '_';
  -- The other comps this admin belongs to (never personal data or this comp).
  select coalesce(array_agg(x), array[]::text[]) into scopes from unnest(public.ch_my_scopes()) x
   where x <> '*' and x <> pre and x !~ '^p_';
  for r in
    select p.id as pid, lower(trim(coalesce(p.data ->> 'email', ''))) as em, coalesce(p.data ->> 'src', '') as src,
           lower(trim(coalesce(p.data ->> 'name', ''))) as nm
      from public.docs p
     where p.collection = pre || 'players'
       and coalesce((p.data ->> 'deleted')::boolean, false) = false
  loop
    if exists (select 1 from public.docs m where m.collection = pre || 'members' and m.data ->> 'playerId' = r.pid) then continue; end if;
    u := null;
    -- 1. Their email signs in to the Clubhouse.
    if r.em <> '' and exists (select 1 from public.allowed_users a where a.email = r.em) then
      select id::text into u from auth.users where lower(email) = r.em limit 1;
    end if;
    -- 2. The player quick add copied them from.
    if u is null and r.src ~ '^[a-z0-9]{1,24}:[A-Za-z0-9_-]{1,40}$' then
      sc := split_part(r.src, ':', 1); spid := split_part(r.src, ':', 2);
      sp := case when sc = 'main' then '' else 'c_' || sc || '_' end;
      if sp = any(scopes) then
        select m.id into u from public.docs m where m.collection = sp || 'members' and m.data ->> 'playerId' = spid limit 1;
      end if;
    end if;
    -- 3. Exactly the same full name, linked to one login, in the admin's other comps.
    if u is null and length(r.nm) >= 3 and array_length(scopes, 1) is not null then
      select count(distinct m.id), min(m.id) into k, u
        from public.docs o join public.docs m on m.collection = left(o.collection, length(o.collection) - length('players')) || 'members' and m.data ->> 'playerId' = o.id
       where left(o.collection, length(o.collection) - length('players')) = any(scopes)
         and o.collection ~ 'players$' and lower(trim(coalesce(o.data ->> 'name', ''))) = r.nm
         and coalesce((o.data ->> 'deleted')::boolean, false) = false;
      if k is distinct from 1 then u := null; end if;
    end if;
    if u is null then continue; end if;
    cur := null;
    select data ->> 'playerId' into cur from public.docs where collection = pre || 'members' and id = u;
    if cur is not null and cur <> r.pid then continue; end if;
    insert into public.docs (collection, id, data, updated_at)
      values (pre || 'members', u, jsonb_build_object('playerId', r.pid, 'ts', (extract(epoch from now()) * 1000)::bigint, 'auto', true), now())
      on conflict (collection, id) do update set data = excluded.data, updated_at = now();
    update public.docs set data = jsonb_set(data, '{members}', coalesce(data -> 'members', '{}'::jsonb) || jsonb_build_object(u, true)), updated_at = now()
     where collection = 'comps' and id = p_comp;
    n := n + 1;
  end loop;
  return json_build_object('linked', n);
end $$;
revoke all on function public.comp_link_known(text) from public, anon;
grant execute on function public.comp_link_known(text) to authenticated;

select 'ok' as comp_link_from_other_comps_ready;
