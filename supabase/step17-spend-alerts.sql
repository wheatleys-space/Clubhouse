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
