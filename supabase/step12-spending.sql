







-- =====================================================================
-- The Clubhouse: Claude spending screen and a monthly cap set in the app
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
-- =====================================================================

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








