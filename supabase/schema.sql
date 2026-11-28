-- =====================================================================
-- The Clubhouse: Supabase setup (Phase 1)
-- Paste all of this into Supabase > SQL Editor > New query, then Run.
-- Safe to run again: it only creates what is missing.
-- =====================================================================

-- ---------- Who is allowed in ----------
-- Only emails in this table can read or write Clubhouse data.
create table if not exists public.allowed_users (
  email      text primary key check (email = lower(email)),
  is_owner   boolean not null default false,
  note       text,
  added_at   timestamptz not null default now()
);
alter table public.allowed_users enable row level security;
-- No policies: the browser can never read or change this list directly.

create or replace function public.is_allowed() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users
                 where email = lower(coalesce(auth.jwt() ->> 'email', '')));
$$;

create or replace function public.is_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users
                   where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false);
$$;

-- What the app asks after sign-in.
create or replace function public.clubhouse_me() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object('allowed', public.is_allowed(), 'is_owner', public.is_owner());
$$;
revoke all on function public.clubhouse_me() from anon;

-- ---------- The documents ----------
create table if not exists public.docs (
  collection  text not null,
  id          text not null,
  data        jsonb not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  primary key (collection, id)
);
create index if not exists docs_ts on public.docs (collection, (data -> 'ts'));

alter table public.docs enable row level security;
drop policy if exists docs_read   on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;
create policy docs_read   on public.docs for select to authenticated using (public.is_allowed());
create policy docs_insert on public.docs for insert to authenticated with check (public.is_allowed());
create policy docs_update on public.docs for update to authenticated using (public.is_allowed()) with check (public.is_allowed());
create policy docs_delete on public.docs for delete to authenticated using (public.is_allowed());

-- Live updates
do $$ begin
  alter publication supabase_realtime add table public.docs;
exception when duplicate_object then null; end $$;

-- ---------- Leases (only one phone writes each Claude item) ----------
create table if not exists public.locks (
  key         text primary key,
  holder      text not null,
  expires_at  timestamptz not null
);
alter table public.locks enable row level security;

create or replace function public.acquire_lock(p_key text, p_holder text, p_ttl_ms integer)
returns boolean language plpgsql security definer set search_path = public as $$
declare got text;
begin
  if not public.is_allowed() then return false; end if;
  insert into public.locks (key, holder, expires_at)
  values (p_key, p_holder, now() + make_interval(secs => greatest(p_ttl_ms, 1000) / 1000.0))
  on conflict (key) do update
     set holder = excluded.holder, expires_at = excluded.expires_at
   where public.locks.expires_at < now()
  returning key into got;
  delete from public.locks where expires_at < now() - interval '1 day';
  return got is not null;
end $$;
revoke all on function public.acquire_lock(text, text, integer) from anon;

-- ---------- Claude spending ----------
create table if not exists public.usage (
  month          text primary key,          -- e.g. 2026-11
  calls          integer not null default 0,
  input_tokens   bigint  not null default 0,
  output_tokens  bigint  not null default 0,
  cost_usd       numeric(10,4) not null default 0,
  updated_at     timestamptz not null default now()
);
alter table public.usage enable row level security;
drop policy if exists usage_read on public.usage;
create policy usage_read on public.usage for select to authenticated using (public.is_allowed());

-- Called only by the `claude` Edge Function (service role).
create or replace function public.add_usage(p_month text, p_in bigint, p_out bigint, p_cost numeric)
returns void language sql security definer set search_path = public as $$
  insert into public.usage (month, calls, input_tokens, output_tokens, cost_usd)
  values (p_month, 1, p_in, p_out, p_cost)
  on conflict (month) do update set
    calls = public.usage.calls + 1,
    input_tokens = public.usage.input_tokens + excluded.input_tokens,
    output_tokens = public.usage.output_tokens + excluded.output_tokens,
    cost_usd = public.usage.cost_usd + excluded.cost_usd,
    updated_at = now();
$$;
revoke all on function public.add_usage(text, bigint, bigint, numeric) from anon, authenticated;

-- ---------- Photos ----------
insert into storage.buckets (id, name, public)
values ('clubhouse', 'clubhouse', true)
on conflict (id) do nothing;

drop policy if exists clubhouse_upload on storage.objects;
create policy clubhouse_upload on storage.objects for insert to authenticated
  with check (bucket_id = 'clubhouse' and public.is_allowed());

-- ---------- Table permissions ----------
-- Newer Supabase projects don't grant these automatically. Row-level security
-- (above) still decides which rows each person can actually touch.
grant usage on schema public to authenticated, service_role;
grant select, insert, update, delete on public.docs to authenticated;
grant select on public.usage to authenticated;
grant all on public.docs, public.locks, public.usage, public.allowed_users, public.heartbeat to service_role;
grant execute on function public.clubhouse_me() to authenticated;
grant execute on function public.acquire_lock(text, text, integer) to authenticated;
grant execute on function public.is_allowed() to authenticated, service_role;
grant execute on function public.is_owner() to authenticated, service_role;
grant execute on function public.add_usage(text, bigint, bigint, numeric) to service_role;

-- ---------- Keep the free project awake ----------
-- Free projects pause after about a week of quiet. This makes a small real
-- write every two days, and the GitHub keep-alive workflow calls ping() too.
create table if not exists public.heartbeat (
  id      integer primary key default 1 check (id = 1),
  beat_at timestamptz not null default now(),
  source  text
);
alter table public.heartbeat enable row level security;

create or replace function public.ping(p_source text default 'web') returns text
language sql security definer set search_path = public as $$
  insert into public.heartbeat (id, beat_at, source) values (1, now(), left(p_source, 20))
  on conflict (id) do update set beat_at = now(), source = left(excluded.source, 20);
  select 'ok';
$$;
grant execute on function public.ping(text) to anon, authenticated;

create extension if not exists pg_cron;
select cron.unschedule('clubhouse-keepalive')
  where exists (select 1 from cron.job where jobname = 'clubhouse-keepalive');
select cron.schedule('clubhouse-keepalive', '17 3 */2 * *', $$select public.ping('cron')$$);
