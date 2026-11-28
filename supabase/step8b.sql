







-- =====================================================================
-- The Clubhouse: link people to their player when you approve them
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
-- =====================================================================

alter table public.allowed_users add column if not exists player_id text;

-- clubhouse_me now also says which player the owner linked them to.
create or replace function public.clubhouse_me() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'allowed', public.is_allowed(),
    'is_owner', public.is_owner(),
    'player_id', (select player_id from public.allowed_users
                   where email = lower(coalesce(auth.jwt() ->> 'email', ''))));
$$;

create or replace function public.access_overview() returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at) order by created_at)
                           from public.access_requests where status = 'pending'), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', a.email, 'owner', a.is_owner, 'name', coalesce(r.name, a.note), 'player', a.player_id) order by a.is_owner desc, a.email)
                            from public.allowed_users a left join public.access_requests r on r.email = a.email), '[]'::json)
  );
end $$;

-- Replace the earlier versions with ones that also take a player.
drop function if exists public.access_decide(text, boolean);
drop function if exists public.access_add(text, text);

create or replace function public.access_decide(p_email text, p_approve boolean, p_player text default null) returns void
language plpgsql security definer set search_path = public as $$
declare who text;
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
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
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  if lower(trim(p_email)) !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then raise exception 'That email doesn''t look right'; end if;
  insert into public.allowed_users (email, note, player_id)
  values (lower(trim(p_email)), nullif(left(trim(p_name), 60), ''), nullif(p_player, ''))
  on conflict (email) do update set player_id = coalesce(excluded.player_id, public.allowed_users.player_id);
end $$;

-- Change (or clear) the player for someone already approved.
create or replace function public.access_link(p_email text, p_player text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  update public.allowed_users set player_id = nullif(p_player, '') where email = lower(p_email);
end $$;

revoke all on function public.access_decide(text, boolean, text) from public, anon;
revoke all on function public.access_add(text, text, text) from public, anon;
revoke all on function public.access_link(text, text) from public, anon;
grant execute on function public.access_decide(text, boolean, text) to authenticated;
grant execute on function public.access_add(text, text, text) to authenticated;
grant execute on function public.access_link(text, text) to authenticated;
revoke all on function public.clubhouse_me() from public, anon;
grant execute on function public.clubhouse_me() to authenticated;








