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
