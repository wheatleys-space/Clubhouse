-- =====================================================================
-- The Clubhouse: per-person Claude limits and an exact monthly cap
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included at the end of schema.sql for new projects.)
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
