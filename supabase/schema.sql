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


-- ---------- Per-person Claude limits and exact monthly cap ----------
-- One row per Claude call. A call reserves its worst-case cost first,
-- then records the real cost when it finishes.
create table if not exists public.claude_calls (
  id             bigint generated always as identity primary key,
  email          text not null,
  at             timestamptz not null default now(),
  reserved_usd   numeric(10,4) not null,
  cost_usd       numeric(10,4),
  input_tokens   integer,
  output_tokens  integer
);
create index if not exists claude_calls_email_at on public.claude_calls (email, at desc);
create index if not exists claude_calls_at on public.claude_calls (at desc);
alter table public.claude_calls enable row level security;
-- No policies: only the claude Edge Function (server key) uses this table.

create or replace function public.claude_begin(
  p_email text, p_reserve numeric, p_cap numeric, p_per_hour integer, p_per_day integer
) returns json language plpgsql security definer set search_path = public as $$
declare n_hour integer; n_day integer; spent numeric; new_id bigint;
begin
  -- One call at a time decides, so simultaneous calls can't overshoot the cap.
  perform pg_advisory_xact_lock(hashtext('clubhouse_claude_budget'));

  select count(*) filter (where at > now() - interval '1 hour'), count(*)
    into n_hour, n_day
    from public.claude_calls
   where email = p_email and at > now() - interval '1 day';
  if n_hour >= p_per_hour then return json_build_object('ok', false, 'reason', 'hour'); end if;
  if n_day  >= p_per_day  then return json_build_object('ok', false, 'reason', 'day');  end if;

  select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) into spent
    from public.claude_calls
   where at >= date_trunc('month', now());
  if spent + p_reserve > p_cap then return json_build_object('ok', false, 'reason', 'cap'); end if;

  insert into public.claude_calls (email, reserved_usd) values (p_email, p_reserve)
  returning id into new_id;
  return json_build_object('ok', true, 'id', new_id);
end $$;

create or replace function public.claude_finish(p_id bigint, p_in integer, p_out integer, p_cost numeric)
returns void language plpgsql security definer set search_path = public as $$
begin
  update public.claude_calls
     set cost_usd = p_cost, input_tokens = p_in, output_tokens = p_out
   where id = p_id;
  if p_cost > 0 then
    perform public.add_usage(to_char(now(), 'YYYY-MM'), p_in, p_out, p_cost);
  end if;
end $$;

revoke all on function public.claude_begin(text, numeric, numeric, integer, integer) from public, anon, authenticated;
revoke all on function public.claude_finish(bigint, integer, integer, numeric) from public, anon, authenticated;
grant all on public.claude_calls to service_role;
grant execute on function public.claude_begin(text, numeric, numeric, integer, integer) to service_role;
grant execute on function public.claude_finish(bigint, integer, integer, numeric) to service_role;

-- Postgres lets everyone run new functions by default; take that away where it isn't needed.
revoke all on function public.add_usage(text, bigint, bigint, numeric) from public, anon, authenticated;
grant execute on function public.add_usage(text, bigint, bigint, numeric) to service_role;
revoke all on function public.acquire_lock(text, text, integer) from public, anon;
grant execute on function public.acquire_lock(text, text, integer) to authenticated;
revoke all on function public.clubhouse_me() from public, anon;
grant execute on function public.clubhouse_me() to authenticated;

-- ---------- Access requests (people ask to join; the owner approves in the app) ----------
create table if not exists public.access_requests (
  email       text primary key check (email = lower(email)),
  name        text not null,
  note        text,
  status      text not null default 'pending' check (status in ('pending', 'approved', 'declined')),
  created_at  timestamptz not null default now(),
  decided_at  timestamptz
);
alter table public.access_requests enable row level security;
-- No policies: only the signin function and the owner-only functions below use it.
grant all on public.access_requests to service_role;

-- Everything the owner's Access screen shows.
create or replace function public.access_overview() returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at) order by created_at)
                           from public.access_requests where status = 'pending'), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', a.email, 'owner', a.is_owner, 'name', coalesce(r.name, a.note)) order by a.is_owner desc, a.email)
                            from public.allowed_users a left join public.access_requests r on r.email = a.email), '[]'::json)
  );
end $$;

create or replace function public.access_decide(p_email text, p_approve boolean) returns void
language plpgsql security definer set search_path = public as $$
declare who text;
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  select name into who from public.access_requests where email = lower(p_email);
  update public.access_requests set status = case when p_approve then 'approved' else 'declined' end, decided_at = now()
   where email = lower(p_email);
  if p_approve then
    insert into public.allowed_users (email, note) values (lower(p_email), who) on conflict (email) do nothing;
  end if;
end $$;

create or replace function public.access_add(p_email text, p_name text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  if lower(trim(p_email)) !~ '^[^\s@]+@[^\s@]+\.[^\s@]{2,}$' then raise exception 'That email doesn''t look right'; end if;
  insert into public.allowed_users (email, note) values (lower(trim(p_email)), nullif(left(trim(p_name), 60), ''))
  on conflict (email) do nothing;
end $$;

create or replace function public.access_remove(p_email text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  delete from public.allowed_users where email = lower(p_email) and not is_owner;
  update public.access_requests set status = 'declined', decided_at = now() where email = lower(p_email);
end $$;

revoke all on function public.access_overview() from public, anon;
revoke all on function public.access_decide(text, boolean) from public, anon;
revoke all on function public.access_add(text, text) from public, anon;
revoke all on function public.access_remove(text) from public, anon;
grant execute on function public.access_overview() to authenticated;
grant execute on function public.access_decide(text, boolean) to authenticated;
grant execute on function public.access_add(text, text) to authenticated;
grant execute on function public.access_remove(text) to authenticated;

-- ---------- Link approved people to their player ----------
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

-- ---------- Weather every 15 minutes ----------
create extension if not exists pg_net;
create extension if not exists pg_cron;

select cron.unschedule('clubhouse-weather')
  where exists (select 1 from cron.job where jobname = 'clubhouse-weather');

select cron.schedule('clubhouse-weather', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/weather',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);

-- ---------- Course lookup cache ----------
-- Scorecards found by course lookup, so each course is only paid for once.
create table if not exists public.course_cache (
  key         text primary key,
  result      jsonb not null,
  created_at  timestamptz not null default now()
);
alter table public.course_cache enable row level security;
-- No policies: only the `course` Edge Function (server key) reads and writes it.
grant all on public.course_cache to service_role;

-- ---------- Failed calls don't count towards the per-person limits ----------
create or replace function public.claude_begin(
  p_email text, p_reserve numeric, p_cap numeric, p_per_hour integer, p_per_day integer
) returns json language plpgsql security definer set search_path = public as $$
declare n_hour integer; n_day integer; spent numeric; new_id bigint;
begin
  -- One call at a time decides, so simultaneous calls can't overshoot the cap.
  perform pg_advisory_xact_lock(hashtext('clubhouse_claude_budget'));

  -- Calls that failed without costing anything (cost recorded as 0) don't count.
  select count(*) filter (where at > now() - interval '1 hour'), count(*)
    into n_hour, n_day
    from public.claude_calls
   where email = p_email and at > now() - interval '1 day'
     and coalesce(cost_usd, reserved_usd) > 0;
  if n_hour >= p_per_hour then return json_build_object('ok', false, 'reason', 'hour'); end if;
  if n_day  >= p_per_day  then return json_build_object('ok', false, 'reason', 'day');  end if;

  select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) into spent
    from public.claude_calls
   where at >= date_trunc('month', now());
  if spent + p_reserve > p_cap then return json_build_object('ok', false, 'reason', 'cap'); end if;

  insert into public.claude_calls (email, reserved_usd) values (p_email, p_reserve)
  returning id into new_id;
  return json_build_object('ok', true, 'id', new_id);
end $$;
revoke all on function public.claude_begin(text, numeric, numeric, integer, integer) from public, anon, authenticated;
grant execute on function public.claude_begin(text, numeric, numeric, integer, integer) to service_role;

-- ---------- Spending screen and a cap set in the app ----------
-- App-wide settings the owner can change in the app.
create table if not exists public.app_settings (
  key         text primary key,
  value       text not null,
  updated_at  timestamptz not null default now()
);
alter table public.app_settings enable row level security;
-- No policies: read and written only through the functions below.
grant all on public.app_settings to service_role;

-- The monthly cap: the owner's setting wins over the Edge Functions' default.
create or replace function public.claude_begin(
  p_email text, p_reserve numeric, p_cap numeric, p_per_hour integer, p_per_day integer
) returns json language plpgsql security definer set search_path = public as $$
declare n_hour integer; n_day integer; spent numeric; new_id bigint; cap numeric;
begin
  -- One call at a time decides, so simultaneous calls can't overshoot the cap.
  perform pg_advisory_xact_lock(hashtext('clubhouse_claude_budget'));

  -- Calls that failed without costing anything (cost recorded as 0) don't count.
  select count(*) filter (where at > now() - interval '1 hour'), count(*)
    into n_hour, n_day
    from public.claude_calls
   where email = p_email and at > now() - interval '1 day'
     and coalesce(cost_usd, reserved_usd) > 0;
  if n_hour >= p_per_hour then return json_build_object('ok', false, 'reason', 'hour'); end if;
  if n_day  >= p_per_day  then return json_build_object('ok', false, 'reason', 'day');  end if;

  cap := coalesce((select value::numeric from public.app_settings where key = 'claude_cap_usd'), p_cap);
  select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) into spent
    from public.claude_calls
   where at >= date_trunc('month', now());
  if spent + p_reserve > cap then return json_build_object('ok', false, 'reason', 'cap'); end if;

  insert into public.claude_calls (email, reserved_usd) values (p_email, p_reserve)
  returning id into new_id;
  return json_build_object('ok', true, 'id', new_id);
end $$;
revoke all on function public.claude_begin(text, numeric, numeric, integer, integer) from public, anon, authenticated;
grant execute on function public.claude_begin(text, numeric, numeric, integer, integer) to service_role;

-- Everything the owner's spending screen shows.
create or replace function public.usage_overview() returns json
language plpgsql stable security definer set search_path = public as $$
declare m timestamptz := date_trunc('month', now());
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  return json_build_object(
    'month', to_char(now(), 'YYYY-MM'),
    'cap', (select value::numeric from public.app_settings where key = 'claude_cap_usd'),
    'spent', (select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) from public.claude_calls where at >= m),
    'calls', (select count(*) from public.claude_calls where at >= m and coalesce(cost_usd, reserved_usd) > 0),
    'people', coalesce((
      select json_agg(x order by x.cost desc) from (
        select c.email,
               coalesce(r.name, a.note) as name,
               count(*) filter (where coalesce(c.cost_usd, c.reserved_usd) > 0) as calls,
               round(sum(coalesce(c.cost_usd, c.reserved_usd)), 2) as cost
          from public.claude_calls c
          left join public.allowed_users a on a.email = c.email
          left join public.access_requests r on r.email = c.email
         where c.at >= m
         group by c.email, coalesce(r.name, a.note)
      ) x), '[]'::json),
    'months', coalesce((
      select json_agg(json_build_object('month', month, 'calls', calls, 'cost', round(cost_usd, 2)) order by month desc)
        from (select * from public.usage order by month desc limit 6) u), '[]'::json)
  );
end $$;

create or replace function public.usage_set_cap(p_cap numeric) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  if p_cap is null or p_cap < 0 or p_cap > 200 then raise exception 'Choose a cap between 0 and 200 US dollars'; end if;
  insert into public.app_settings (key, value, updated_at) values ('claude_cap_usd', p_cap::text, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;

revoke all on function public.usage_overview() from public, anon;
revoke all on function public.usage_set_cap(numeric) from public, anon;
grant execute on function public.usage_overview() to authenticated;
grant execute on function public.usage_set_cap(numeric) to authenticated;
