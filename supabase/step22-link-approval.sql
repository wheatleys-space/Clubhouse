-- ---------- Step 22: an admin approves who links to which player ----------
-- Before: anyone could link their login to any player nobody else had.
-- Now: people ask, and an admin approves it in Settings > Admin > Roles.
-- Admins, the comp creator and the owner can still link directly, and so can anyone
-- whose player the owner chose when approving them. A comp with no admin yet is open, as before.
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
    -- Linking to a player needs an admin, unless the owner chose it when approving this login.
    -- People can still ask (a "want" on their own link), keep the player they have, or unlink.
    if pid is not null and pid is distinct from (od ->> 'playerId') and (mine is null or pid <> mine) then
      perform public.ch_deny('An admin needs to approve that. Your request has been sent.');
    end if;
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
