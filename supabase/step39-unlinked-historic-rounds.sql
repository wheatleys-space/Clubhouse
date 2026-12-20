-- Step 39 (read-only): historic rounds that fall outside every trip, by golfer first name and year, plus the past trips list.
-- No scores shown. Changes nothing.
with tr as (select id, data from public.docs where collection = 'trips'),
h as (
  select hr.id, hr.data from public.docs hr where hr.collection = 'hrounds'
    and not exists (select 1 from tr where tr.id = hr.data->>'tripId')
    and not exists (select 1 from tr where tr.id = 'hon:' || (hr.data->>'honId'))
    and not exists (select 1 from tr where (tr.data->>'start') ~ '^\d{4}-\d{2}-\d{2}' and (tr.data->>'end') ~ '^\d{4}-\d{2}-\d{2}'
                     and left(hr.data->>'date',10) between left(tr.data->>'start',10) and left(tr.data->>'end',10))
    and not exists (select 1 from tr where (tr.data->>'virtual')::boolean and tr.data->>'ym' = left(hr.data->>'date',7))
    and not exists (select 1 from tr where (tr.data->>'approxDates')::boolean and left(tr.data->>'start',7) = left(hr.data->>'date',7))
)
select 'unlinked' as what, split_part(coalesce(p.data->>'name','?'),' ',1) as golfer, left(h.data->>'date',7) as month, count(*) as n
  from h left join public.docs p on p.collection = 'players' and p.id = h.data->>'pid' group by 2,3
union all
select 'trip', coalesce(data->>'name',id), left(coalesce(data->>'start', data->>'ym',''),10) || case when (data->>'imported')::boolean then ' imported' else '' end
       || case when (data->>'virtual')::boolean then ' virtual' else '' end, null
  from tr where coalesce(data->>'start', data->>'ym','') < '2018'
order by 1 desc, 3;
