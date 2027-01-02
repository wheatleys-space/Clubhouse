-- Step 47 (safe to run again): golfers who already use the Clubhouse join a new comp automatically.
-- When a comp's admin adds a golfer with an email, and that email already signs in to the Clubhouse,
-- this adds them to the comp and links their login to that player. No invite link needed.
-- Only the comp's own admin (or an owner) can run it, only for their comp, and only for players already in it.
-- It never gives anyone new access to the Clubhouse: emails that don't sign in already are skipped.

create or replace function public.comp_link_known(p_comp text) returns json
language plpgsql security definer set search_path = public, auth as $$
declare pre text; r record; u uuid; n int := 0; cur text;
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if coalesce(p_comp, '') in ('', 'main') or p_comp !~ '^[a-z0-9]{1,24}$' then return json_build_object('linked', 0); end if;
  if not (public.is_owner() or public.ch_comp_manager(p_comp)) then raise exception 'Only this comp''s admin can do this' using errcode = '42501'; end if;
  pre := 'c_' || p_comp || '_';
  for r in
    select p.id as pid, lower(trim(p.data ->> 'email')) as em
      from public.docs p
     where p.collection = pre || 'players'
       and coalesce(trim(p.data ->> 'email'), '') <> ''
       and coalesce((p.data ->> 'deleted')::boolean, false) = false
  loop
    -- Already linked to someone in this comp? Leave it.
    if exists (select 1 from public.docs m where m.collection = pre || 'members' and m.data ->> 'playerId' = r.pid) then continue; end if;
    -- Only people who already sign in to the Clubhouse.
    if not exists (select 1 from public.allowed_users a where a.email = r.em) then continue; end if;
    u := null;
    select id into u from auth.users where lower(email) = r.em limit 1;
    if u is null then continue; end if;
    -- Their login already linked to a different player here? Leave it for the admin.
    cur := null;
    select data ->> 'playerId' into cur from public.docs where collection = pre || 'members' and id = u::text;
    if cur is not null and cur <> r.pid then continue; end if;
    insert into public.docs (collection, id, data, updated_at)
      values (pre || 'members', u::text, jsonb_build_object('playerId', r.pid, 'ts', (extract(epoch from now()) * 1000)::bigint, 'auto', true), now())
      on conflict (collection, id) do update set data = excluded.data, updated_at = now();
    update public.docs set data = jsonb_set(data, '{members}', coalesce(data -> 'members', '{}'::jsonb) || jsonb_build_object(u::text, true)), updated_at = now()
     where collection = 'comps' and id = p_comp;
    n := n + 1;
  end loop;
  return json_build_object('linked', n);
end $$;
revoke all on function public.comp_link_known(text) from public, anon;
grant execute on function public.comp_link_known(text) to authenticated;

select 'ok' as comp_link_known_ready;
