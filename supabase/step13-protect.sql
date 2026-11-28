







-- =====================================================================
-- The Clubhouse: protect identities and roles, and keep a change log
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
--
-- Enforced in the database (so they hold even outside the app):
--   * account links: you can only link your own login, and only to a player
--     nobody else holds (unless an admin releases it, or the owner pre-linked
--     you when approving you);
--   * chat: post as yourself or as the bot; react to anything; edit or delete
--     only your own messages unless you're an admin;
--   * roles and settings: admins change anything; a role holder can hand over,
--     cover or resign their own role; anyone can switch the current trip.
-- Recorded, not blocked: every change to scores, bets, Calcutta, money, poker,
-- players, handicaps, trips, roles and account links goes into change_log.
-- The owner and the server jobs are never blocked.
-- =====================================================================

-- The player this login is linked to, in a comp (collection prefix).
create or replace function public.ch_my_player(p_prefix text) returns text
language sql stable security definer set search_path = public as $$
  select data ->> 'playerId' from public.docs
   where collection = p_prefix || 'members' and id = auth.uid()::text;
$$;

-- Is this login an admin of this comp?
create or replace function public.ch_is_admin(p_prefix text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare admins jsonb; me text;
begin
  if public.is_owner() then return true; end if;
  -- The person who created a comp is its admin.
  if exists (select 1 from public.docs where collection = 'comps'
              and (p_prefix = 'c_' || id || '_' or p_prefix = 'c_' || id || '_t_')
              and data ->> 'createdBy' = auth.uid()::text) then return true; end if;
  admins := (select data -> 'roles' -> 'admin' from public.docs where collection = p_prefix || 'config' and id = 'main');
  -- Nobody holds admin yet: open to everyone, as in the app.
  if admins is null or jsonb_typeof(admins) <> 'array' or jsonb_array_length(admins) = 0 then return true; end if;
  me := public.ch_my_player(p_prefix);
  return me is not null and admins ? me;
end $$;

-- Keys of a JSON object (none if it isn't one).
create or replace function public.ch_keys(j jsonb) returns setof text language sql immutable as $$
  select jsonb_object_keys(case when jsonb_typeof(j) = 'object' then j else '{}'::jsonb end);
$$;

create or replace function public.ch_deny(msg text) returns void language plpgsql as $$
begin
  raise exception using errcode = 'P0001', message = 'Clubhouse: ' || msg;
end $$;

create or replace function public.docs_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  coll text := coalesce(new.collection, old.collection);
  base text; pre text; me text; admin boolean; pid text; mine text;
  od jsonb; nd jsonb; k text; holders jsonb; temp jsonb; op text := tg_op;
begin
  -- Server jobs, the SQL editor and the owner are never blocked.
  if auth.uid() is null or public.is_owner() then return coalesce(new, old); end if;

  base := substring(coll from '(members|config|messages)$');
  if base is null then return coalesce(new, old); end if;
  pre := left(coll, length(coll) - length(base));
  admin := public.ch_is_admin(pre);
  if admin then return coalesce(new, old); end if;
  me := public.ch_my_player(pre);
  od := case when tg_op = 'INSERT' then null else old.data end;
  nd := case when tg_op = 'DELETE' then null else new.data end;
  -- The app saves with "add, or update if it exists". Postgres checks that as an
  -- add first, so judge it against what's already there.
  if tg_op = 'INSERT' then
    select data into od from public.docs where collection = new.collection and id = new.id;
    if found then op := 'UPDATE'; end if;
  end if;

  ------------------------------------------------------------------ links
  if base = 'members' then
    -- The player the owner chose for this login when approving them.
    mine := (select player_id from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', '')));
    if tg_op = 'DELETE' then
      if old.id = auth.uid()::text or (mine is not null and od ->> 'playerId' = mine) then return old; end if;
      perform public.ch_deny('Only an admin can release someone else''s player.');
    end if;
    if new.id <> auth.uid()::text then perform public.ch_deny('You can only link your own login.'); end if;
    pid := nd ->> 'playerId';
    if pid is not null and (mine is null or pid <> mine) and exists (
      select 1 from public.docs where collection = coll and id <> new.id and data ->> 'playerId' = pid) then
      perform public.ch_deny('That player is linked to someone else. Ask an admin to release it.');
    end if;
    return new;
  end if;

  ------------------------------------------------------------------- chat
  if base = 'messages' then
    if tg_op = 'DELETE' then
      if me is not null and od ->> 'pid' = me then return old; end if;
      perform public.ch_deny('Only an admin can delete someone else''s message.');
    end if;
    if op = 'UPDATE' and (od - 'reactions') = (nd - 'reactions') then return new; end if; -- reactions only
    if op = 'UPDATE' and not (me is not null and od ->> 'pid' = me) then
      perform public.ch_deny('Only an admin can change someone else''s message.');
    end if;
    if (nd ->> 'pid' = 'claude' and nd -> 'bot' = 'true'::jsonb) or (me is not null and nd ->> 'pid' = me) then return new; end if;
    perform public.ch_deny('You can only post as yourself.');
  end if;

  -------------------------------------------------------- roles, settings
  if base = 'config' then
    if tg_op = 'DELETE' or new.id <> 'main' then perform public.ch_deny('Only an admin can change these settings.'); end if;
    od := coalesce(od, '{}'::jsonb);
    -- Settings other than these are admin only.
    for k in select public.ch_keys(nd) union select public.ch_keys(od) loop
      if k in ('roles', 'roleTemp', 'roleResign', 'currentTripId') then continue; end if;
      if (od -> k) is distinct from (nd -> k) then perform public.ch_deny('Only an admin can change these settings.'); end if;
    end loop;
    -- Roles: only a holder (or whoever is covering) can hand over, cover or resign their own role.
    for k in select public.ch_keys(nd -> 'roles') union select public.ch_keys(od -> 'roles')
             union select public.ch_keys(nd -> 'roleTemp') union select public.ch_keys(od -> 'roleTemp')
             union select public.ch_keys(nd -> 'roleResign') union select public.ch_keys(od -> 'roleResign') loop
      if (od -> 'roles' -> k) is not distinct from (nd -> 'roles' -> k)
         and (od -> 'roleTemp' -> k) is not distinct from (nd -> 'roleTemp' -> k)
         and (od -> 'roleResign' -> k) is not distinct from (nd -> 'roleResign' -> k) then continue; end if;
      holders := case when jsonb_typeof(od -> 'roles' -> k) = 'array' then od -> 'roles' -> k else '[]'::jsonb end;
      temp := od -> 'roleTemp' -> k;
      if me is null or not (holders ? me or coalesce(temp ->> 'to' = me, false) or coalesce(temp ->> 'from' = me, false)) then
        perform public.ch_deny('Only an admin or the person holding that role can change it.');
      end if;
    end loop;
    return new;
  end if;

  return coalesce(new, old);
end $$;

drop trigger if exists docs_guard on public.docs;
create trigger docs_guard before insert or update or delete on public.docs
  for each row execute function public.docs_guard();

-- --------------------------------------------------------------- change log
create table if not exists public.change_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  who         text not null,
  action      text not null,          -- added, changed, deleted
  collection  text not null,
  doc_id      text not null,
  old_data    jsonb,
  new_data    jsonb
);
create index if not exists change_log_at on public.change_log (at desc);
alter table public.change_log enable row level security;
-- No policies: read through change_log_recent() (owner only).
grant all on public.change_log to service_role;

create or replace function public.docs_log() returns trigger
language plpgsql security definer set search_path = public as $$
declare coll text := coalesce(new.collection, old.collection); base text;
begin
  -- Test mode copies aren't logged.
  if coll ~ '(^|_)t_' then return null; end if;
  base := substring(coll from '(scores|bets|trades|expenses|payments|poker|players|requests|hcpconf|trips|config|members|aces|honours)$');
  if base is null then return null; end if;
  if tg_op = 'UPDATE' and old.data = new.data then return null; end if;
  insert into public.change_log (who, action, collection, doc_id, old_data, new_data)
  values (coalesce(lower(auth.jwt() ->> 'email'), 'system'),
          case tg_op when 'INSERT' then 'added' when 'UPDATE' then 'changed' else 'deleted' end,
          coll, coalesce(new.id, old.id),
          case when tg_op = 'INSERT' then null else old.data end,
          case when tg_op = 'DELETE' then null else new.data end);
  return null;
end $$;

drop trigger if exists docs_log on public.docs;
create trigger docs_log after insert or update or delete on public.docs
  for each row execute function public.docs_log();

-- The owner's change log screen: newest first, with which fields changed.
create or replace function public.change_log_recent(p_limit integer default 100, p_before bigint default null) returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  return coalesce((
    select json_agg(x order by x.id desc) from (
      select c.id, c.at, c.who, coalesce(r.name, a.note) as name, c.action, c.collection, c.doc_id,
             coalesce(c.new_data, c.old_data) as data,
             (select coalesce(json_agg(k), '[]'::json) from (
                select public.ch_keys(c.new_data) as k union select public.ch_keys(c.old_data)
              ) ks where c.action = 'changed' and (c.old_data -> ks.k) is distinct from (c.new_data -> ks.k)) as fields
        from public.change_log c
        left join public.allowed_users a on a.email = c.who
        left join public.access_requests r on r.email = c.who
       where p_before is null or c.id < p_before
       order by c.id desc
       limit least(greatest(coalesce(p_limit, 100), 1), 500)
    ) x), '[]'::json);
end $$;
revoke all on function public.change_log_recent(integer, bigint) from public, anon;
grant execute on function public.change_log_recent(integer, bigint) to authenticated;

revoke all on function public.ch_my_player(text) from public, anon;
revoke all on function public.ch_is_admin(text) from public, anon;
grant execute on function public.ch_my_player(text) to authenticated;
grant execute on function public.ch_is_admin(text) to authenticated;

-- Keep the change log to about a year.
select cron.unschedule('clubhouse-log-tidy')
  where exists (select 1 from cron.job where jobname = 'clubhouse-log-tidy');
select cron.schedule('clubhouse-log-tidy', '41 4 * * 0', $$delete from public.change_log where at < now() - interval '400 days'$$);








