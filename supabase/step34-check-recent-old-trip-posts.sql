-- Step 34 (read-only): counts the chat posts from the last 30 days that belong to trips that finished before December 2026,
-- by kind and trip. No message text is shown. Changes nothing.
select coalesce(m.data->>'ruling', case when (m.data->>'bot')::boolean then 'bot' else 'person' end) as kind,
       coalesce(t.data->>'name', '(no trip)') as trip, count(*) as posts,
       to_char(to_timestamp(min((m.data->>'ts')::bigint)/1000.0), 'YYYY-MM-DD HH24:MI') as first_at
  from public.docs m left join public.docs t on t.collection = 'trips' and t.id = m.data->>'tripId'
 where m.collection = 'messages' and coalesce((m.data->>'gone')::boolean, false) = false
   and (m.data->>'ts') ~ '^\d+$' and (m.data->>'ts')::bigint > (extract(epoch from now() - interval '30 days') * 1000)
 group by 1, 2 order by 3 desc limit 40;
