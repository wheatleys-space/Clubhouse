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
