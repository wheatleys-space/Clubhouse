-- ---------- Comp admins can let people in ----------
-- Until now only the app owner could approve, decline, add or remove people, or link them to a player.
-- This lets the main comp's admins (Settings > Admin > Roles: Admin) do it too, so join requests
-- can go to the comp admin instead of the owner. The owner can still do everything, and an admin
-- can never remove an owner.

-- Is this login the app owner, or an admin of the main comp? (Unlike ch_is_admin, an empty admin
-- list does not count: someone has to actually hold the Admin role.)
create or replace function public.can_manage_access() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare admins jsonb; me text;
begin
  if public.is_owner() then return true; end if;
  admins := (select data -> 'roles' -> 'admin' from public.docs where collection = 'config' and id = 'main');
  if admins is null or jsonb_typeof(admins) <> 'array' then return false; end if;
  me := (select data ->> 'playerId' from public.docs where collection = 'members' and id = auth.uid()::text);
  return me is not null and admins ? me;
end $$;
revoke all on function public.can_manage_access() from public, anon;
grant execute on function public.can_manage_access() to authenticated;

create or replace function public.access_overview() returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at) order by created_at)
                           from public.access_requests where status = 'pending'), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', a.email, 'owner', a.is_owner, 'name', coalesce(r.name, a.note), 'player', a.player_id) order by a.is_owner desc, a.email)
                            from public.allowed_users a left join public.access_requests r on r.email = a.email), '[]'::json)
  );
end $$;

create or replace function public.access_decide(p_email text, p_approve boolean, p_player text default null) returns void
language plpgsql security definer set search_path = public as $$
declare who text;
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  select name into who from public.access_requests where email = lower(p_email);
  update public.access_requests set status = case when p_approve then 'approved' else 'declined' end, decided_at = now()
   where email = lower(p_email);
  if p_approve then
    insert into public.allowed_users (email, note, player_id) values (lower(p_email), who, nullif(p_player, ''))
    on conflict (email) do update set player_id = coalesce(excluded.player_id, public.allowed_users.player_id);
  end if;
end $$;

create or replace function public.access_add(p_email text, p_name text, p_player text default null) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  if lower(trim(p_email)) !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then raise exception 'That email doesn''t look right'; end if;
  insert into public.allowed_users (email, note, player_id)
  values (lower(trim(p_email)), nullif(left(trim(p_name), 60), ''), nullif(p_player, ''))
  on conflict (email) do update set player_id = coalesce(excluded.player_id, public.allowed_users.player_id);
end $$;

create or replace function public.access_link(p_email text, p_player text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  update public.allowed_users set player_id = nullif(p_player, '') where email = lower(p_email);
end $$;

create or replace function public.access_remove(p_email text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  delete from public.allowed_users where email = lower(p_email) and not is_owner;
  update public.access_requests set status = 'declined', decided_at = now() where email = lower(p_email) and not exists (select 1 from public.allowed_users where email = lower(p_email) and is_owner);
end $$;
