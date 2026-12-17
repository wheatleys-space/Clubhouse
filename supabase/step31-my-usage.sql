-- ---------- Step 31: each golfer can see their own Claude usage ----------
-- Returns only the signed-in person's own calls: this month and the last 12 months,
-- split by where they were made (the Personal app tags its calls 'personal-<feature>').
create or replace function public.my_claude_usage() returns json
language plpgsql stable security definer set search_path = public as $$
declare em text := lower(coalesce(auth.jwt() ->> 'email', '')); m timestamptz := date_trunc('month', now());
begin
  if em = '' or not public.is_allowed() then return null; end if;
  return json_build_object(
    'month', to_char(now(), 'YYYY-MM'),
    'usd_per_aud', (select nullif(data ->> 'usdPerAud', '')::numeric from public.docs where collection = 'billing' and id = '_owner'),
    'by_kind', coalesce((
      select json_agg(json_build_object('kind', kind, 'calls', calls, 'cost', round(cost, 4)) order by cost desc) from (
        select case when trip like 'personal%' then trip else 'clubhouse' end as kind,
               count(*) as calls, sum(coalesce(cost_usd, reserved_usd)) as cost
          from public.claude_calls
         where lower(email) = em and at >= m and coalesce(cost_usd, reserved_usd) > 0
         group by 1) k), '[]'::json),
    'months', coalesce((
      select json_agg(json_build_object('month', month, 'calls', calls, 'cost', round(cost, 4), 'personal', round(pcost, 4)) order by month desc) from (
        select to_char(date_trunc('month', at), 'YYYY-MM') as month, count(*) as calls,
               sum(coalesce(cost_usd, reserved_usd)) as cost,
               sum(coalesce(cost_usd, reserved_usd)) filter (where trip like 'personal%') as pcost
          from public.claude_calls
         where lower(email) = em and at >= m - interval '11 months' and coalesce(cost_usd, reserved_usd) > 0
         group by 1) x), '[]'::json)
  );
end $$;
revoke all on function public.my_claude_usage() from public, anon;
grant execute on function public.my_claude_usage() to authenticated;
