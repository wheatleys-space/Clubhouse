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

-- ---------- Protect identities and roles; change log ----------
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

-- ---------- Push notifications and settings that follow you ----------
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








-- ---------- Charge Claude spending back to a trip ----------
-- What Claude cost between two times, grouped by player, so the app can add it
-- to a trip's expenses. Anyone approved can see the totals (not the prompts).
-- p_prefix is the comp's collection prefix ('' for the main comp).
create or replace function public.claude_charge(p_from timestamptz, p_to timestamptz, p_prefix text default '')
returns json language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_allowed() then raise exception 'Not on the list' using errcode = '42501'; end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > interval '400 days' then
    raise exception 'Choose a period of up to a year';
  end if;
  if p_prefix !~ '^[a-z0-9_]{0,60}$' then raise exception 'Bad comp'; end if;
  return coalesce((
    select json_agg(json_build_object('player', x.player, 'cost', x.cost))
      from (
        select coalesce(d.data->>'playerId', a.player_id) as player,
               round(sum(coalesce(c.cost_usd, c.reserved_usd)), 4) as cost
          from public.claude_calls c
          left join public.allowed_users a on a.email = c.email
          left join auth.users u on lower(u.email) = c.email
          left join public.docs d on d.collection = p_prefix || 'members' and d.id = u.id::text
         where c.at >= p_from and c.at < p_to
           and coalesce(c.cost_usd, c.reserved_usd) > 0
         group by 1
      ) x), '[]'::json);
end $$;
revoke all on function public.claude_charge(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.claude_charge(timestamptz, timestamptz, text) to authenticated;








-- ---------- Claude spending by day, so overlapping trips can share it ----------
-- What Claude cost each day (Sydney time) between two times, by player. The app splits
-- each day's cost between the trips that are charging on that day.
-- p_prefix is the comp's collection prefix ('' for the main comp).
create or replace function public.claude_charge_days(p_from timestamptz, p_to timestamptz, p_prefix text default '')
returns json language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_allowed() then raise exception 'Not on the list' using errcode = '42501'; end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > interval '800 days' then
    raise exception 'Choose a period of up to two years';
  end if;
  if p_prefix !~ '^[a-z0-9_]{0,60}$' then raise exception 'Bad comp'; end if;
  return coalesce((
    select json_agg(json_build_object('day', x.day, 'player', x.player, 'cost', x.cost) order by x.day)
      from (
        select to_char(c.at at time zone 'Australia/Sydney', 'YYYY-MM-DD') as day,
               coalesce(d.data->>'playerId', a.player_id) as player,
               round(sum(coalesce(c.cost_usd, c.reserved_usd)), 4) as cost
          from public.claude_calls c
          left join public.allowed_users a on a.email = c.email
          left join auth.users u on lower(u.email) = c.email
          left join public.docs d on d.collection = p_prefix || 'members' and d.id = u.id::text
         where c.at >= p_from and c.at < p_to
           and coalesce(c.cost_usd, c.reserved_usd) > 0
         group by 1, 2
      ) x), '[]'::json);
end $$;
revoke all on function public.claude_charge_days(timestamptz, timestamptz, text) from public, anon;
grant execute on function public.claude_charge_days(timestamptz, timestamptz, text) to authenticated;








-- ---------- Alert the owners each time Claude spending passes another step (US$5 to start) ----------
-- The step is an app setting the owner can change in Settings > Admin > Chat (0 turns alerts off).
insert into public.app_settings (key, value, updated_at) values ('claude_alert_step_usd', '5', now())
on conflict (key) do nothing;

-- When a Claude call's cost is recorded, check whether this month's total has crossed a step.
-- If so, ask the push function to tell the owners (it re-checks the figures itself).
create or replace function public.claude_spend_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare step numeric; total numeric; before numeric;
begin
  if new.cost_usd is null or new.cost_usd is not distinct from old.cost_usd then return null; end if;
  step := coalesce((select value::numeric from public.app_settings where key = 'claude_alert_step_usd'), 5);
  if step is null or step <= 0 then return null; end if;
  select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) into total
    from public.claude_calls where at >= date_trunc('month', now());
  -- This month's total with and without this call: alert if it crossed a step
  before := total - new.cost_usd;
  if floor(total / step) > floor(before / step) then
    perform net.http_post(
      url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/push',
      headers := '{"Content-Type": "application/json"}'::jsonb,
      body := jsonb_build_object('kind', 'spend'),
      timeout_milliseconds := 30000);
  end if;
  return null;
end $$;

drop trigger if exists claude_spend_alert on public.claude_calls;
create trigger claude_spend_alert after update of cost_usd on public.claude_calls
  for each row execute function public.claude_spend_alert();

-- The owner sets the step (0 to turn the alerts off).
create or replace function public.usage_set_alert(p_step numeric) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  if p_step is null or p_step < 0 or p_step > 200 then raise exception 'Choose an amount between 0 and 200 US dollars'; end if;
  insert into public.app_settings (key, value, updated_at) values ('claude_alert_step_usd', p_step::text, now())
  on conflict (key) do update set value = excluded.value, updated_at = now();
end $$;
revoke all on function public.usage_set_alert(numeric) from public, anon;
grant execute on function public.usage_set_alert(numeric) to authenticated;

-- The spending screen also shows the alert step.
create or replace function public.usage_overview() returns json
language plpgsql stable security definer set search_path = public as $$
declare m timestamptz := date_trunc('month', now());
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  return json_build_object(
    'month', to_char(now(), 'YYYY-MM'),
    'cap', (select value::numeric from public.app_settings where key = 'claude_cap_usd'),
    'alert_step', (select value::numeric from public.app_settings where key = 'claude_alert_step_usd'),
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
revoke all on function public.usage_overview() from public, anon;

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

-- ---------- Owners area: who has joined, their groups, and Claude spending by group ----------
-- Each Claude call now records which group (comp) it was for. Older calls, from before
-- this step, are put against the person's group when they are in just one.
alter table public.claude_calls add column if not exists comp text;

-- Everything the Owners area shows. App owners only.
--   people: everyone on the list, when they joined and last signed in, and their groups
--           (comp prefix '' is the main comp, 'c_<id>_' another comp) with the player they are linked to
--   spend:  Claude cost by month (Sydney time) and group; group is null when it can't be told,
--           and 'bot' for the weather roasts that have no group
create or replace function public.owner_overview() returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can see this' using errcode = '42501'; end if;
  return (
    with mem as (
      select d.id as uid, regexp_replace(d.collection, 'members$', '') as prefix, d.data->>'playerId' as player
        from public.docs d
       where d.collection ~ '^(c_[a-z0-9]+_)?members$'
    ),
    mem_named as (
      select m.uid, m.prefix, m.player, p.data->>'name' as player_name
        from mem m
        left join public.docs p on p.collection = m.prefix || 'players' and p.id = m.player
    ),
    ppl as (
      select a.email, a.is_owner, a.added_at, u.id::text as uid, u.last_sign_in_at,
             (select r.name from public.access_requests r where r.email = a.email) as asked_as
        from public.allowed_users a
        left join auth.users u on lower(u.email) = a.email
    ),
    one_group as (
      select uid, min(prefix) as prefix from mem group by uid having count(*) = 1
    ),
    calls as (
      select to_char(c.at at time zone 'Australia/Sydney', 'YYYY-MM') as month,
             case when c.email = 'weather-bot' and c.comp is null then 'bot' else coalesce(c.comp, g.prefix) end as grp,
             coalesce(c.cost_usd, c.reserved_usd) as cost
        from public.claude_calls c
        left join auth.users u on lower(u.email) = c.email
        left join one_group g on g.uid = u.id::text
       where coalesce(c.cost_usd, c.reserved_usd) > 0
    )
    select json_build_object(
      'people', coalesce((
        select json_agg(json_build_object(
                 'email', p.email, 'owner', p.is_owner, 'added', p.added_at, 'last', p.last_sign_in_at,
                 'name', coalesce((select m.player_name from mem_named m where m.uid = p.uid and m.player_name is not null order by m.prefix limit 1), p.asked_as),
                 'groups', coalesce((select json_agg(json_build_object('prefix', m.prefix, 'player', m.player, 'name', m.player_name) order by m.prefix)
                                       from mem_named m where m.uid = p.uid), '[]'::json))
               order by p.added_at)
          from ppl p), '[]'::json),
      'spend', coalesce((
        select json_agg(json_build_object('month', x.month, 'group', x.grp, 'cost', x.cost, 'calls', x.n) order by x.month, x.grp)
          from (select month, grp, round(sum(cost), 4) as cost, count(*)::int as n from calls group by 1, 2) x), '[]'::json)
    ));
end $$;
revoke all on function public.owner_overview() from public, anon;
grant execute on function public.owner_overview() to authenticated;

-- ---------- Claude spending: trip alerts to the comp admin, a balance estimate, owner settings ----------
-- Needs step 19. Each Claude call now also records the trip it was for (the trip open in the app).
alter table public.claude_calls add column if not exists comp text;
alter table public.claude_calls add column if not exists trip text;
create index if not exists claude_calls_comp_trip on public.claude_calls (comp, trip) where trip is not null;

-- Settings (all US$, 0 turns an alert off):
--   claude_alert_step_usd      owners: each time this month's total passes another step (step 17)
--   claude_trip_alert_usd      comp admin: each time a trip's total passes another step
--   claude_low_balance_usd     owners: when the estimated Claude balance drops below this
--   claude_balance_usd / claude_balance_at   the balance the owner last read in the Claude Console, and when
insert into public.app_settings (key, value, updated_at) values
  ('claude_trip_alert_usd', '5', now()), ('claude_low_balance_usd', '5', now())
on conflict (key) do nothing;

create or replace function public.claude_setting(p_key text) returns numeric
language sql stable security definer set search_path = public as $$
  select case when value ~ '^-?[0-9]+(\.[0-9]+)?$' then value::numeric end from public.app_settings where key = p_key $$;
revoke all on function public.claude_setting(text) from public, anon, authenticated;

-- What the app has recorded since the owner last entered the balance, and the estimate.
create or replace function public.claude_balance_est() returns numeric
language sql stable security definer set search_path = public as $$
  select case when public.claude_setting('claude_balance_usd') is null then null else
    public.claude_setting('claude_balance_usd') - coalesce((
      select sum(coalesce(cost_usd, reserved_usd)) from public.claude_calls
       where at >= coalesce((select value::timestamptz from public.app_settings where key = 'claude_balance_at'), now())), 0) end $$;
revoke all on function public.claude_balance_est() from public, anon, authenticated;
grant execute on function public.claude_balance_est() to service_role;

-- When a call's cost is recorded: this month's step (owners), the trip's step (comp admin), a low balance (owners).
-- The push function re-checks the figures and sends each alert once.
create or replace function public.claude_spend_alert() returns trigger
language plpgsql security definer set search_path = public as $$
declare step numeric; total numeric; low numeric; est numeric;
  hook text := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/push';
begin
  if new.cost_usd is null or new.cost_usd is not distinct from old.cost_usd then return null; end if;
  -- this month, all groups
  step := coalesce(public.claude_setting('claude_alert_step_usd'), 5);
  if step > 0 then
    select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) into total
      from public.claude_calls where at >= date_trunc('month', now());
    if floor(total / step) > floor((total - new.cost_usd) / step) then
      perform net.http_post(url := hook, headers := '{"Content-Type": "application/json"}'::jsonb,
        body := jsonb_build_object('kind', 'spend'), timeout_milliseconds := 30000);
    end if;
  end if;
  -- this trip
  step := coalesce(public.claude_setting('claude_trip_alert_usd'), 5);
  if step > 0 and new.trip is not null and new.comp is not null then
    select coalesce(sum(coalesce(cost_usd, reserved_usd)), 0) into total
      from public.claude_calls where comp = new.comp and trip = new.trip;
    if floor(total / step) > floor((total - new.cost_usd) / step) then
      perform net.http_post(url := hook, headers := '{"Content-Type": "application/json"}'::jsonb,
        body := jsonb_build_object('kind', 'trip_spend', 'comp', new.comp, 'trip', new.trip), timeout_milliseconds := 30000);
    end if;
  end if;
  -- the balance
  low := coalesce(public.claude_setting('claude_low_balance_usd'), 5);
  est := public.claude_balance_est();
  if low > 0 and est is not null and est < low and est + new.cost_usd >= low then
    perform net.http_post(url := hook, headers := '{"Content-Type": "application/json"}'::jsonb,
      body := jsonb_build_object('kind', 'low_balance'), timeout_milliseconds := 30000);
  end if;
  return null;
end $$;

drop trigger if exists claude_spend_alert on public.claude_calls;
create trigger claude_spend_alert after update of cost_usd on public.claude_calls
  for each row execute function public.claude_spend_alert();

-- The owner's settings. Leave any of them null to keep it as it is.
create or replace function public.owner_spend_settings(p_month_step numeric, p_trip_step numeric, p_low numeric, p_balance numeric)
returns void language plpgsql security definer set search_path = public as $$
declare k text; v numeric;
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  foreach k in array array['claude_alert_step_usd', 'claude_trip_alert_usd', 'claude_low_balance_usd', 'claude_balance_usd'] loop
    v := case k when 'claude_alert_step_usd' then p_month_step when 'claude_trip_alert_usd' then p_trip_step
                when 'claude_low_balance_usd' then p_low else p_balance end;
    if v is null then continue; end if;
    if v < 0 or v > 10000 then raise exception 'Choose an amount between 0 and 10,000 US dollars'; end if;
    insert into public.app_settings (key, value, updated_at) values (k, v::text, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end loop;
  if p_balance is not null then
    insert into public.app_settings (key, value, updated_at) values ('claude_balance_at', now()::text, now())
    on conflict (key) do update set value = excluded.value, updated_at = now();
  end if;
end $$;
revoke all on function public.owner_spend_settings(numeric, numeric, numeric, numeric) from public, anon;
grant execute on function public.owner_spend_settings(numeric, numeric, numeric, numeric) to authenticated;

-- The Owners area: step 19's figures plus spending by trip, the settings and the balance estimate.
create or replace function public.owner_spend() returns json
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_owner() then raise exception 'Only the app owner can see this' using errcode = '42501'; end if;
  return json_build_object(
    'month_step', coalesce(public.claude_setting('claude_alert_step_usd'), 5),
    'trip_step', coalesce(public.claude_setting('claude_trip_alert_usd'), 5),
    'low', coalesce(public.claude_setting('claude_low_balance_usd'), 5),
    'balance', public.claude_setting('claude_balance_usd'),
    'balance_at', (select value from public.app_settings where key = 'claude_balance_at'),
    'balance_est', public.claude_balance_est(),
    'trips', coalesce((
      select json_agg(json_build_object('comp', x.comp, 'trip', x.trip, 'name', x.name, 'cost', x.cost, 'calls', x.n) order by x.cost desc)
        from (select c.comp, c.trip, (select d.data->>'name' from public.docs d where d.collection = c.comp || 'trips' and d.id = c.trip) as name,
                     round(sum(coalesce(c.cost_usd, c.reserved_usd)), 4) as cost, count(*)::int as n
                from public.claude_calls c
               where c.trip is not null and c.comp is not null and coalesce(c.cost_usd, c.reserved_usd) > 0
               group by c.comp, c.trip) x), '[]'::json));
end $$;
revoke all on function public.owner_spend() from public, anon;
grant execute on function public.owner_spend() to authenticated;

-- ---------- Owners can make someone an owner, or stop them being one, from More > Owners ----------
-- There must always be at least one owner, and you can't remove yourself.
create or replace function public.owner_set(p_email text, p_owner boolean) returns void
language plpgsql security definer set search_path = public as $$
declare e text := lower(trim(coalesce(p_email, '')));
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  if e !~ '^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$' then raise exception 'That doesn''t look like an email address'; end if;
  if not coalesce(p_owner, false) then
    if e = lower(coalesce(auth.jwt() ->> 'email', '')) then raise exception 'You can''t remove yourself as an owner. Ask another owner to do it.'; end if;
    if (select count(*) from public.allowed_users where is_owner and email <> e) < 1 then raise exception 'There must always be at least one owner'; end if;
    update public.allowed_users set is_owner = false where email = e;
  else
    insert into public.allowed_users (email, is_owner) values (e, true)
    on conflict (email) do update set is_owner = true;
    update public.access_requests set status = 'approved', decided_at = now() where email = e and status = 'pending';
  end if;
end $$;
revoke all on function public.owner_set(text, boolean) from public, anon;
grant execute on function public.owner_set(text, boolean) to authenticated;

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

-- ---------- Step 23: weekly backups ----------
-- A private Storage bucket for backups (no policies, so only the server can read or write it),
-- and a weekly job that asks the `backup` function to make one. The function skips it if the
-- last backup is under 6 days old, keeps the newest 12, and owners download them in More > Owners > Settings.
insert into storage.buckets (id, name, public) values ('backups', 'backups', false)
on conflict (id) do update set public = false;

create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.unschedule('clubhouse-backup')
  where exists (select 1 from cron.job where jobname = 'clubhouse-backup');
-- Mondays about 3:17am Sydney time (Sunday 16:17 UTC)
select cron.schedule('clubhouse-backup', '17 16 * * 0', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/backup',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$$);

-- ---------- Step 24: restore from a backup ----------
-- Owners restore in More > Owners > Settings > Backups. The backup function checks they're an owner,
-- makes a safety backup of how things are now, then calls restore_docs with the backup's records.
-- restore_docs puts one comp (or everything) back exactly as it was, in one go: records added since
-- are removed, changed ones put back, deleted ones returned. Test mode copies and who has access
-- (allowed users, owners) are never touched. Restored chat messages don't send notifications.

-- Which collections a restore covers: '' is Manly Masters, 'c_xxx_' another comp, 'all' everything.
create or replace function public.restore_in_scope(p_coll text, p_scope text) returns boolean
language sql immutable as $$
  select case
    when p_coll ~ '^(c_[a-z0-9]+_)?t_' then false            -- Test mode copies
    when p_scope = 'all' then true
    when p_scope = '' then p_coll !~ '^c_' and p_coll <> 'comps'
    else left(p_coll, length(p_scope)) = p_scope
  end $$;

create or replace function public.restore_docs(p_scope text, p_docs jsonb) returns json
language plpgsql security definer set search_path = public as $$
declare n_del int; n_put int; n_all int;
begin
  if p_scope is null or not (p_scope = 'all' or p_scope ~ '^(c_[a-z0-9]{1,40}_)?$') then raise exception 'Unknown comp'; end if;
  if jsonb_typeof(p_docs) <> 'array' then raise exception 'Not a Clubhouse backup'; end if;
  perform set_config('clubhouse.restoring', '1', true);      -- no chat notifications for restored messages
  create temp table _r on commit drop as
    select e ->> 'collection' as c, e ->> 'id' as i, coalesce(e -> 'data', '{}'::jsonb) as d
      from jsonb_array_elements(p_docs) e
     where e ->> 'collection' is not null and e ->> 'id' is not null and public.restore_in_scope(e ->> 'collection', p_scope);
  select count(*) into n_all from _r;
  delete from public.docs x
   where public.restore_in_scope(x.collection, p_scope)
     and not exists (select 1 from _r where _r.c = x.collection and _r.i = x.id);
  get diagnostics n_del = row_count;
  insert into public.docs (collection, id, data, updated_at)
  select c, i, d, now() from _r
  on conflict (collection, id) do update set data = excluded.data, updated_at = now()
   where public.docs.data is distinct from excluded.data;
  get diagnostics n_put = row_count;
  return json_build_object('records', n_all, 'removed', n_del, 'put_back', n_put);
end $$;
revoke all on function public.restore_docs(text, jsonb) from public, anon, authenticated;
grant execute on function public.restore_docs(text, jsonb) to service_role;

-- Chat notifications skip restored messages.
create or replace function public.docs_push() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if current_setting('clubhouse.restoring', true) = '1' then return null; end if;
  if new.collection !~ 'messages$' or new.collection ~ '(^|_)t_' then return null; end if;
  perform net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/push',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := jsonb_build_object('kind', 'message', 'collection', new.collection, 'id', new.id),
    timeout_milliseconds := 30000);
  return null;
end $$;

-- ---------- Step 25: backups every day ----------
-- The backup job now runs daily (about 3:17am Sydney). Each run makes the weekly full backup when
-- it's due, and a backup of any comp with a trip from a week before it starts until a day after it ends.
-- Backups after big moments (rounds, Calcutta, bets, poker, payments) come from the app.
create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.unschedule('clubhouse-backup')
  where exists (select 1 from cron.job where jobname = 'clubhouse-backup');
select cron.schedule('clubhouse-backup', '17 16 * * *', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/backup',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$$);

-- ---------- Step 26: plans and trip passes (owners only) ----------
-- Each comp's plan (free or paid, and the price) and which trip passes are paid live in
-- the "billing" collection. Everyone signed in can read it, so the app knows what's
-- unlocked, but only an owner (or a server job) can change it.
create or replace function public.billing_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if coalesce(new.collection, old.collection) <> 'billing' then return coalesce(new, old); end if;
  if auth.uid() is null or public.is_owner() then return coalesce(new, old); end if;
  perform public.ch_deny('Only an owner can change plans and trip passes.');
  return null;
end $$;

drop trigger if exists billing_guard on public.docs;
create trigger billing_guard before insert or update or delete on public.docs
  for each row execute function public.billing_guard();

-- Restoring Manly Masters (or any one comp) never touches plans and passes. Only
-- "Everything" does.
create or replace function public.restore_in_scope(p_coll text, p_scope text) returns boolean
language sql immutable as $$
  select case
    when p_coll ~ '^(c_[a-z0-9]+_)?t_' then false            -- Test mode copies
    when p_scope = 'all' then true
    when p_scope = '' then p_coll !~ '^c_' and p_coll not in ('comps', 'billing')
    else left(p_coll, length(p_scope)) = p_scope
  end $$;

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

-- ---------- Step 28: each comp's data is private to its members ----------
-- Until now anyone signed in could read every comp's data. Now:
--   * Manly Masters (the main comp) is open to everyone already in it, as before. People who came in
--     through another comp's invite link, or to start their own group, don't see it unless a Manly
--     Masters admin links them to a player there.
--   * Any other comp is open only to the person who made it, the people who joined it, and anyone
--     its admin let in with its invite link.
--   * Its entry in "comps" and its plan in "billing" follow the same rule, so comp codes are no
--     longer visible to everyone. Joining with a code goes through comp_join().
--   * Owners see everything. Server jobs are never limited.

-- Which comp a document belongs to: '' = Manly Masters, 'c_<id>_' = another comp, '*' = shared.
create or replace function public.ch_scope(p_coll text, p_id text) returns text
language sql immutable as $$
  select case
    when p_coll ~ '^c_[a-z0-9]+_' then substring(p_coll from '^(c_[a-z0-9]+_)')
    when p_coll in ('comps', 'billing') then case when p_id = 'main' then '' else 'c_' || p_id || '_' end
    when p_coll = 'feedback' then '*'
    else ''
  end $$;

-- Can this login see Manly Masters? Yes unless they came in through another comp (or to start their
-- own) and nobody has linked them to a Manly Masters player since.
create or replace function public.ch_main_ok() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare em text := lower(coalesce(auth.jwt() ->> 'email', '')); rq record;
begin
  if public.is_owner() then return true; end if;
  if not public.is_allowed() then return false; end if;
  if exists (select 1 from public.docs where collection = 'members' and id = auth.uid()::text) then return true; end if;
  if exists (select 1 from public.allowed_users where email = em and player_id is not null) then return true; end if;
  if exists (select 1 from public.docs where collection = 'comps' and id = 'main' and coalesce(data -> 'members', '{}'::jsonb) ? auth.uid()::text) then return true; end if;
  select comp, intent into rq from public.access_requests where email = em;
  if found and ((rq.comp is not null and rq.comp <> 'main') or rq.intent = 'new') then return false; end if;
  return true;
end $$;

-- Every comp scope this login can see.
create or replace function public.ch_my_scopes() returns text[]
language plpgsql stable security definer set search_path = public as $$
declare me text := coalesce(auth.uid()::text, ''); em text := lower(coalesce(auth.jwt() ->> 'email', '')); out text[] := array['*'];
begin
  if me = '' or not public.is_allowed() then return array[]::text[]; end if;
  if public.ch_main_ok() then out := array_append(out, ''::text); end if;
  out := out || coalesce((select array_agg('c_' || c.id || '_') from public.docs c
    where c.collection = 'comps' and c.id <> 'main' and (
      c.data ->> 'createdBy' = me
      or coalesce(c.data -> 'members', '{}'::jsonb) ? me
      or exists (select 1 from public.docs m where m.collection = 'c_' || c.id || '_members' and m.id = me)
      or exists (select 1 from public.access_requests r where r.email = em and r.comp = c.id and r.status = 'approved'))), array[]::text[]);
  return out;
end $$;
revoke all on function public.ch_main_ok() from public, anon;
revoke all on function public.ch_my_scopes() from public, anon;
grant execute on function public.ch_main_ok() to authenticated;
grant execute on function public.ch_my_scopes() to authenticated;

drop policy if exists docs_read on public.docs;
drop policy if exists docs_insert on public.docs;
drop policy if exists docs_update on public.docs;
drop policy if exists docs_delete on public.docs;
create policy docs_read on public.docs for select to authenticated using (
  (select public.is_owner()) or (
    (select public.is_allowed())
    and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])
    and (collection <> 'feedback' or left(id, 37) = auth.uid()::text || '_')));
create policy docs_insert on public.docs for insert to authenticated with check (
  (select public.is_owner()) or (
    (select public.is_allowed()) and (
      public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])
      -- Starting a new comp: its entry names you as the creator.
      or (collection = 'comps' and id <> 'main' and data ->> 'createdBy' = auth.uid()::text))));
create policy docs_update on public.docs for update to authenticated
  using ((select public.is_owner()) or ((select public.is_allowed()) and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])))
  with check ((select public.is_owner()) or ((select public.is_allowed()) and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])));
create policy docs_delete on public.docs for delete to authenticated
  using ((select public.is_owner()) or ((select public.is_allowed()) and public.ch_scope(collection, id) = any ((select public.ch_my_scopes())::text[])));

-- Join a comp with its code (from an invite link or typed in). Not Manly Masters: that's by approval.
create or replace function public.comp_join(p_code text) returns json
language plpgsql security definer set search_path = public as $$
declare c record; code text := lower(trim(coalesce(p_code, '')));
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if code = 'main' or code !~ '^[a-z0-9]{1,24}$' then raise exception 'No comp with that code'; end if;
  select id, data into c from public.docs where collection = 'comps' and (id = code or data ->> 'code' = code) limit 1;
  if not found then raise exception 'No comp with that code'; end if;
  update public.docs set data = jsonb_set(data, '{members}', coalesce(data -> 'members', '{}'::jsonb) || jsonb_build_object(auth.uid()::text, true)), updated_at = now()
   where collection = 'comps' and id = c.id;
  return json_build_object('id', c.id, 'name', c.data ->> 'name');
end $$;
revoke all on function public.comp_join(text) from public, anon;
grant execute on function public.comp_join(text) to authenticated;

-- Tell the app whether this login can see Manly Masters, and which comp their invite was for.
create or replace function public.clubhouse_me() returns json
language sql stable security definer set search_path = public as $$
  select json_build_object(
    'allowed', public.is_allowed(),
    'is_owner', public.is_owner(),
    'player_id', (select player_id from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))),
    'main', public.ch_main_ok(),
    'invited', (select comp from public.access_requests where email = lower(coalesce(auth.jwt() ->> 'email', '')) and status = 'approved' and comp is not null and comp <> 'main'));
$$;
revoke all on function public.clubhouse_me() from public, anon;
grant execute on function public.clubhouse_me() to authenticated;

-- ---------- Step 29: invite resets, the course library, private photos, and "Add to Manly Masters" ----------
-- 1. A comp's invite code can be reset, and only its current code works. Only the comp's admin
--    (or whoever made it) can change its name, code or history. Everyone else can only add or
--    remove themselves.
-- 2. Course library: search every comp's courses by name (course details only: par, stroke index,
--    rating and slope). Nothing else about other comps is shared.
-- 3. Photos are private. New photos are filed under their comp and only that comp's members (and
--    owners) can see them. Older photos (filed before this step) keep working as they did.
-- 4. Manly Masters admins can add someone who came in through another comp to Manly Masters.

-- ---------- 4. Add to Manly Masters ----------
alter table public.allowed_users add column if not exists in_main boolean;

create or replace function public.ch_main_ok() returns boolean
language plpgsql stable security definer set search_path = public as $$
declare em text := lower(coalesce(auth.jwt() ->> 'email', '')); rq record;
begin
  if public.is_owner() then return true; end if;
  if not public.is_allowed() then return false; end if;
  if exists (select 1 from public.docs where collection = 'members' and id = auth.uid()::text) then return true; end if;
  if exists (select 1 from public.allowed_users where email = em and (player_id is not null or coalesce(in_main, false))) then return true; end if;
  if exists (select 1 from public.docs where collection = 'comps' and id = 'main' and coalesce(data -> 'members', '{}'::jsonb) ? auth.uid()::text) then return true; end if;
  select comp, intent into rq from public.access_requests where email = em;
  if found and ((rq.comp is not null and rq.comp <> 'main') or rq.intent = 'new') then return false; end if;
  return true;
end $$;

-- The full list, now saying who isn't in Manly Masters yet and which comp they came from.
create or replace function public.access_overview() returns json
language plpgsql stable security definer set search_path = public as $$
declare own boolean := public.is_owner();
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  return json_build_object(
    'pending', coalesce((select json_agg(json_build_object('email', email, 'name', name, 'note', note, 'at', created_at, 'comp', comp, 'intent', intent) order by created_at)
                           from public.access_requests where status = 'pending' and (own or coalesce(comp, '') in ('', 'main'))), '[]'::json),
    'approved', coalesce((select json_agg(json_build_object('email', a.email, 'owner', a.is_owner, 'name', coalesce(r.name, a.note), 'player', a.player_id,
        'outside', (not a.is_owner and not coalesce(a.in_main, false) and a.player_id is null and r.email is not null
                    and ((r.comp is not null and r.comp <> 'main') or r.intent = 'new')
                    and not exists (select 1 from auth.users u join public.docs m on m.collection = 'members' and m.id = u.id::text where lower(u.email) = a.email)),
        'from', case when r.comp is null and r.intent = 'new' then 'their own group'
                     else (select c.data ->> 'name' from public.docs c where c.collection = 'comps' and c.id = r.comp and r.comp <> 'main') end)
        order by a.is_owner desc, a.email)
      from public.allowed_users a left join public.access_requests r on r.email = a.email), '[]'::json)
  );
end $$;

create or replace function public.access_main(p_email text, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.can_manage_access() then raise exception 'Only the app owner or an admin can do this' using errcode = '42501'; end if;
  update public.allowed_users set in_main = case when p_on then true else null end where email = lower(p_email);
end $$;
revoke all on function public.access_main(text, boolean) from public, anon;
grant execute on function public.access_main(text, boolean) to authenticated;

-- ---------- 1. Invite codes ----------
-- Only a comp's current code joins it. (Comps whose code was never changed still use their id.)
create or replace function public.comp_join(p_code text) returns json
language plpgsql security definer set search_path = public as $$
declare c record; code text := lower(trim(coalesce(p_code, '')));
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if code !~ '^[a-z0-9]{1,24}$' then raise exception 'No comp with that code'; end if;
  select id, data into c from public.docs where collection = 'comps' and id <> 'main' and coalesce(nullif(data ->> 'code', ''), id) = code limit 1;
  if not found then raise exception 'No comp with that code'; end if;
  update public.docs set data = jsonb_set(data, '{members}', coalesce(data -> 'members', '{}'::jsonb) || jsonb_build_object(auth.uid()::text, true)), updated_at = now()
   where collection = 'comps' and id = c.id;
  return json_build_object('id', c.id, 'name', c.data ->> 'name');
end $$;

create or replace function public.comps_guard() returns trigger
language plpgsql security definer set search_path = public as $$
declare me text; od jsonb; nd jsonb; k text;
begin
  if coalesce(new.collection, old.collection) <> 'comps' then return coalesce(new, old); end if;
  if auth.uid() is null or public.is_owner() then return coalesce(new, old); end if;
  me := auth.uid()::text;
  if tg_op = 'DELETE' then perform public.ch_deny('Only an owner can delete a comp.'); return null; end if;
  if tg_op = 'INSERT' then
    select data into od from public.docs where collection = 'comps' and id = new.id;
    if not found then
      if new.id = 'main' and public.can_manage_access() then return new; end if;
      if new.id <> 'main' and new.data ->> 'createdBy' = me then return new; end if;
      perform public.ch_deny('You can only start a comp as yourself.'); return null;
    end if;
  else
    od := old.data;
  end if;
  nd := new.data;
  if (nd ->> 'createdBy') is distinct from (od ->> 'createdBy') then perform public.ch_deny('Only an owner can change who made a comp.'); return null; end if;
  if public.ch_comp_manager(new.id) then return new; end if;
  if (od - 'members') is distinct from (nd - 'members') then perform public.ch_deny('Only the comp''s admin can change its name, code or history.'); return null; end if;
  for k in select jsonb_object_keys(coalesce(od -> 'members', '{}'::jsonb) || coalesce(nd -> 'members', '{}'::jsonb)) loop
    if k <> me and (od -> 'members' -> k) is distinct from (nd -> 'members' -> k) then perform public.ch_deny('You can only add or remove yourself.'); return null; end if;
  end loop;
  return new;
end $$;
drop trigger if exists comps_guard on public.docs;
create trigger comps_guard before insert or update or delete on public.docs
  for each row execute function public.comps_guard();

-- ---------- 2. Course library ----------
-- Every word typed must appear somewhere in the course name (any case).
create or replace function public.course_library(p_q text) returns json
language plpgsql stable security definer set search_path = public as $$
declare q text := lower(trim(coalesce(p_q, '')));
begin
  if auth.uid() is null or not public.is_allowed() then raise exception 'Sign in first' using errcode = '42501'; end if;
  if length(q) < 2 then return '[]'::json; end if;
  return coalesce((select json_agg(x order by x.name) from (
    select * from (
      select distinct on (lower(trim(data ->> 'name'))) trim(data ->> 'name') as name, data -> 'rating' as rating, data -> 'slope' as slope, data -> 'par' as par, data -> 'si' as si
        from public.docs
       where collection ~ '^(c_[a-z0-9]+_)?courses$'
         and jsonb_typeof(data -> 'par') = 'array' and coalesce(trim(data ->> 'name'), '') <> ''
         and not exists (select 1 from unnest(string_to_array(q, ' ')) w where w <> '' and position(w in lower(data ->> 'name')) = 0)
       order by lower(trim(data ->> 'name')), updated_at desc) d
    order by d.name limit 25) x), '[]'::json);
end $$;
revoke all on function public.course_library(text) from public, anon;
grant execute on function public.course_library(text) to authenticated;

-- ---------- 3. Private photos ----------
-- c/main/... = Manly Masters, c/<id>/... = that comp. Anything older is shared, as before.
create or replace function public.ch_blob_scope(p_name text) returns text
language sql immutable as $$
  select case
    when p_name ~ '^c/main/' then ''
    when p_name ~ '^c/[a-z0-9]+/' then 'c_' || substring(p_name from '^c/([a-z0-9]+)/') || '_'
    else '*'
  end $$;

update storage.buckets set public = false where id = 'clubhouse';
drop policy if exists clubhouse_upload on storage.objects;
drop policy if exists clubhouse_read on storage.objects;
create policy clubhouse_read on storage.objects for select to authenticated using (
  bucket_id = 'clubhouse' and ((select public.is_owner()) or ((select public.is_allowed())
    and public.ch_blob_scope(name) = any ((select public.ch_my_scopes())::text[]))));
create policy clubhouse_upload on storage.objects for insert to authenticated with check (
  bucket_id = 'clubhouse' and name ~ '^c/[a-z0-9]+/' and ((select public.is_owner()) or ((select public.is_allowed())
    and public.ch_blob_scope(name) = any ((select public.ch_my_scopes())::text[]))));
