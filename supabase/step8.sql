







-- =====================================================================
-- The Clubhouse: Step 8 database update
--   * per-person Claude limits and an exact monthly cap
--   * access requests that the owner approves in the app
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
-- =====================================================================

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

-- Tighten earlier functions: Postgres lets everyone run new functions by
-- default, so take that away where it isn't needed.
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








