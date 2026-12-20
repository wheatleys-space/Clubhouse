-- Step 35 (safe to run again): hides automatic alerts posted in the last 30 days about trips that ended more than 3 weeks
-- before they were posted (e.g. old Mornington, Magenta, Hobart alerts). They are marked gone, not deleted.
-- Shows counts and the id pattern only, no message text.
with hit as (
  select m.id, m.data->>'ruling' as ruling, coalesce(t.data->>'name','?') as trip
    from public.docs m join public.docs t on t.collection = 'trips' and t.id = m.data->>'tripId'
   where m.collection = 'messages' and coalesce((m.data->>'gone')::boolean, false) = false
     and m.data->>'ruling' in ('alert','finance')
     and (m.data->>'ts') ~ '^\d+$' and (m.data->>'ts')::bigint > (extract(epoch from now() - interval '30 days') * 1000)
     and (t.data->>'end') ~ '^\d{4}-\d{2}-\d{2}'
     and to_timestamp((m.data->>'ts')::bigint/1000.0) > (left(t.data->>'end',10))::date + interval '21 days'
), upd as (
  update public.docs d set data = d.data || '{"gone":true}'::jsonb from hit where d.collection = 'messages' and d.id = hit.id returning d.id
)
select hit.trip, hit.ruling, regexp_replace(hit.id, '[0-9]{6,}', 'N', 'g') as id_pattern, count(*) as hidden
  from hit join upd on upd.id = hit.id group by 1,2,3 order by 1,3;
