-- Step 36 (safe to run again): hides roast-bot posts from the last 30 days about rounds or results of trips that ended
-- more than 3 weeks before they were posted. Marked gone, not deleted. Shows counts only.
with hit as (
  select m.id, coalesce(t.data->>'name','?') as trip
    from public.docs m join public.docs t on t.collection = 'trips'
      and regexp_replace(m.data->>'about', '^(round|final|adj)_', '') ~ ('^' || t.id || '(_|$)')
   where m.collection = 'messages' and coalesce((m.data->>'gone')::boolean, false) = false
     and (m.data->>'about') ~ '^(round|final|adj)_'
     and (m.data->>'ts') ~ '^\d+$' and (m.data->>'ts')::bigint > (extract(epoch from now() - interval '30 days') * 1000)
     and (t.data->>'end') ~ '^\d{4}-\d{2}-\d{2}'
     and to_timestamp((m.data->>'ts')::bigint/1000.0) > (left(t.data->>'end',10))::date + interval '21 days'
), upd as (
  update public.docs d set data = d.data || '{"gone":true}'::jsonb from hit where d.collection = 'messages' and d.id = hit.id returning d.id
)
select hit.trip, count(*) as hidden from hit join upd on upd.id = hit.id group by 1 order by 1;
