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
