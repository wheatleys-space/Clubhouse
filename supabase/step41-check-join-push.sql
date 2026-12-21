-- Step 41 (read-only): checks the phone notification for the latest access request.
-- Shows the request's time and status, and for each Manly Masters admin login: how many phones are registered,
-- which app turned them on and when a notification last got through. No emails shown. Changes nothing.
with req as (select created_at, status, comp, intent from public.access_requests order by created_at desc limit 1),
adm as (select jsonb_array_elements_text(data->'roles'->'admin') as pid from public.docs where collection = 'config' and id = 'main'),
mem as (select m.id as uid, m.data->>'playerId' as pid from public.docs m where m.collection = 'members' and m.data->>'playerId' in (select pid from adm))
select 'request' as what, to_char(created_at at time zone 'Australia/Sydney','YYYY-MM-DD HH24:MI') as at, status || ' / ' || coalesce(comp,'(Manly Masters)') || ' / ' || intent as detail, null::bigint as phones
  from req
union all
select 'admin ' || split_part(coalesce(p.data->>'name','?'),' ',1), (select to_char(max(s.last_ok) at time zone 'Australia/Sydney','YYYY-MM-DD HH24:MI') from public.push_subs s where s.uid::text = mem.uid),
       (select string_agg(coalesce(s.sub->>'app','both'), ',') from public.push_subs s where s.uid::text = mem.uid),
       (select count(*) from public.push_subs s where s.uid::text = mem.uid)
  from mem left join public.docs p on p.collection = 'players' and p.id = mem.pid;
