







-- =====================================================================
-- The Clubhouse: push notifications, and settings that follow you
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
-- =====================================================================

-- Each person's settings (which alerts and which pushes), the same on every phone.
create table if not exists public.user_prefs (
  uid         uuid primary key default auth.uid(),
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);
alter table public.user_prefs enable row level security;
drop policy if exists prefs_own on public.user_prefs;
create policy prefs_own on public.user_prefs for all to authenticated
  using (uid = auth.uid()) with check (uid = auth.uid() and public.is_allowed());
grant select, insert, update on public.user_prefs to authenticated;
grant all on public.user_prefs to service_role;

-- One row per phone that has turned notifications on.
create table if not exists public.push_subs (
  endpoint    text primary key,
  uid         uuid not null,
  email       text,
  sub         jsonb not null,
  created_at  timestamptz not null default now(),
  last_ok     timestamptz
);
create index if not exists push_subs_uid on public.push_subs (uid);
alter table public.push_subs enable row level security;
-- No policies: changed only through the functions below and the push Edge Function.
grant all on public.push_subs to service_role;

create or replace function public.push_subscribe(p_sub jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_allowed() then raise exception 'Not on the list' using errcode = '42501'; end if;
  if coalesce(p_sub ->> 'endpoint', '') !~ '^https://' then raise exception 'That isn''t a push subscription'; end if;
  insert into public.push_subs (endpoint, uid, email, sub)
  values (p_sub ->> 'endpoint', auth.uid(), lower(auth.jwt() ->> 'email'), p_sub)
  on conflict (endpoint) do update set uid = excluded.uid, email = excluded.email, sub = excluded.sub;
end $$;

create or replace function public.push_unsubscribe(p_endpoint text) returns void
language sql security definer set search_path = public as $$
  delete from public.push_subs where endpoint = p_endpoint and uid = auth.uid();
$$;

revoke all on function public.push_subscribe(jsonb) from public, anon;
revoke all on function public.push_unsubscribe(text) from public, anon;
grant execute on function public.push_subscribe(jsonb) to authenticated;
grant execute on function public.push_unsubscribe(text) to authenticated;

-- What's already been pushed, so nothing is sent twice.
create table if not exists public.push_sent (
  key  text primary key,
  at   timestamptz not null default now()
);
alter table public.push_sent enable row level security;
grant all on public.push_sent to service_role;

-- New chat messages (including roasts, rulings and handicap alerts) go to the push function.
create or replace function public.docs_push() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.collection !~ 'messages$' or new.collection ~ '(^|_)t_' then return null; end if;
  perform net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/push',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := jsonb_build_object('kind', 'message', 'collection', new.collection, 'id', new.id),
    timeout_milliseconds := 30000);
  return null;
end $$;

drop trigger if exists docs_push on public.docs;
create trigger docs_push after insert on public.docs
  for each row execute function public.docs_push();

-- Forget old "already pushed" records after a month.
select cron.unschedule('clubhouse-push-tidy')
  where exists (select 1 from cron.job where jobname = 'clubhouse-push-tidy');
select cron.schedule('clubhouse-push-tidy', '53 4 * * 0', $$delete from public.push_sent where at < now() - interval '30 days'$$);








