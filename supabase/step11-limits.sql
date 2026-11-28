







-- =====================================================================
-- The Clubhouse: failed Claude calls don't count towards the per-person limits
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
-- =====================================================================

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








