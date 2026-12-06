-- ---------- Step 27: invite links, comp admins let people in, and feedback ----------
-- 1. A join request can come from a comp's invite link (?join=<code>). It's tagged with that comp,
--    so the comp's own admin (or whoever created it) can approve it, not just the owner.
-- 2. Main comp admins see only requests for Manly Masters (or untagged ones). Owners see them all.
-- 3. Feedback: anyone can leave feedback, but only owners can read it all. Everyone else can
--    only read and change their own (doc ids start with their login id), and only owners delete.

alter table public.access_requests add column if not exists comp text;
alter table public.access_requests add column if not exists intent text;

-- Can this login let people into this comp? Owners always. For Manly Masters, as before
-- (step 18). For any other comp: the person who created it, or a player holding its Admin role.
-- Unlike ch_is_admin, an empty admin list doesn't count.
create or replace function public.ch_comp_manager(p_comp text) returns boolean
language plpgsql stable security definer set search_path = public as $$
declare pre text; admins jsonb; me text;
begin
  if public.is_owner() then return true; end if;
  if auth.uid() is null then return false; end if;
  if coalesce(p_comp, '') in ('', 'main') then return public.can_manage_access(); end if;
  if not public.is_allowed() then return false; end if;
  if exists (select 1 from public.docs where collection = 'comps' and id = p_comp
              and data ->> 'createdBy' = auth.uid()::text) then return true; end if;
  pre := 'c_' || p_comp || '_';
  admins := (select data -> 'roles' -> 'admin' from public.docs where collection = pre || 'config' and id = 'main');
  if admins is null or jsonb_typeof(admins) <> 'array' then return false; end if;
  me := (select data ->> 'playerId' from public.docs where collection = pre || 'members' and id = auth.uid()::text);
  return me is not null and admins ? me;
end $$;
revoke all on function public.ch_comp_manager(text) from public, anon;
grant execute on function public.ch_comp_manager(text) to authenticated;

-- The owner sees every request; Manly Masters admins see only Manly Masters' (and untagged) ones.
create or replace function public.access_overview() returns json
language plpgsql stable security definer set search_path = public as $$
declare own boolean := public.is_owner();
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at, 'comp', comp, 'intent', intent) order by created_at)
                           from public.access_requests where status = 'pending' and (own or coalesce(comp, '') in ('', 'main'))), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', a.email, 'owner', a.is_owner, 'name', coalesce(r.name, a.note), 'player', a.player_id) order by a.is_owner desc, a.email)
                            from public.allowed_users a left join public.access_requests r on r.email = a.email), '[]'::json)
  );
end $$;

create or replace function public.access_decide(p_email text, p_approve boolean, p_player text default null) returns void
language plpgsql security definer set search_path = public as $$
declare who text; c text;
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  select name, comp into who, c from public.access_requests where email = lower(p_email);
  if not public.is_owner() and coalesce(c, '') not in ('', 'main') then
    raise exception 'That request is for another comp' using errcode = '42501';
  end if;
  update public.access_requests set status = case when p_approve then 'approved' else 'declined' end, decided_at = now()
   where email = lower(p_email);
  if p_approve then
    insert into public.allowed_users (email, note, player_id) values (lower(p_email), who, nullif(p_player, ''))
    on conflict (email) do update set player_id = coalesce(excluded.player_id, public.allowed_users.player_id);
  end if;
end $$;

-- A comp's own requests, for its admin: who's waiting, and who they've let in.
create or replace function public.comp_access_overview(p_comp text) returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if coalesce(p_comp, '') in ('', 'main') then return public.access_overview(); end if;
  if not public.ch_comp_manager(p_comp) then raise exception 'Only this comp''s admin can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at, 'comp', comp, 'intent', intent) order by created_at)
                           from public.access_requests where status = 'pending' and comp = p_comp), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', r.email, 'owner', false, 'name', r.name, 'player', null) order by r.name)
                            from public.access_requests r join public.allowed_users a on a.email = r.email
                           where r.comp = p_comp and r.status = 'approved'), '[]'::json)
  );
end $$;
revoke all on function public.comp_access_overview(text) from public, anon;
grant execute on function public.comp_access_overview(text) to authenticated;

create or replace function public.comp_access_decide(p_comp text, p_email text, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare who text; c text;
begin
  if coalesce(p_comp, '') in ('', 'main') then perform public.access_decide(p_email, p_approve, null); return; end if;
  if not public.ch_comp_manager(p_comp) then raise exception 'Only this comp''s admin can do this' using errcode = '42501'; end if;
  select name, comp into who, c from public.access_requests where email = lower(p_email);
  if who is null or c is distinct from p_comp then raise exception 'That request isn''t for this comp' using errcode = '42501'; end if;
  update public.access_requests set status = case when p_approve then 'approved' else 'declined' end, decided_at = now()
   where email = lower(p_email);
  if p_approve then
    insert into public.allowed_users (email, note) values (lower(p_email), who) on conflict (email) do nothing;
  end if;
end $$;
revoke all on function public.comp_access_decide(text, text, boolean) from public, anon;
grant execute on function public.comp_access_decide(text, text, boolean) to authenticated;

-- ---------- Feedback ----------
drop policy if exists docs_read on public.docs;
create policy docs_read on public.docs for select to authenticated using (
  public.is_allowed() and (collection <> 'feedback' or public.is_owner() or left(id, 37) = auth.uid()::text || '_'));

create or replace function public.feedback_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.collection, old.collection) <> 'feedback' then return coalesce(new, old); end if;
  if auth.uid() is null or public.is_owner() then return coalesce(new, old); end if;
  if tg_op = 'DELETE' then perform public.ch_deny('Only an owner can delete feedback.'); return null; end if;
  if left(new.id, 37) <> auth.uid()::text || '_' then perform public.ch_deny('You can only leave your own feedback.'); return null; end if;
  if tg_op = 'UPDATE' and left(old.id, 37) <> auth.uid()::text || '_' then perform public.ch_deny('You can only change your own feedback.'); return null; end if;
  return new;
end $$;

drop trigger if exists feedback_guard on public.docs;
create trigger feedback_guard before insert or update or delete on public.docs
  for each row execute function public.feedback_guard();
