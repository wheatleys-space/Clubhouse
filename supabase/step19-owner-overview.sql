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
