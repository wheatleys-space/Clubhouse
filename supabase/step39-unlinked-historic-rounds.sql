-- Step 39 (read-only): historic rounds that fall outside every trip (app trips and honours-board trips),
-- by golfer first name and month. No scores shown. Changes nothing.
with tr as (select id, data from public.docs where collection = 'trips'),
hon as (select id, (data->>'year') || '-' || lpad(coalesce(nullif(data->>'month',''),'1'),2,'0') as ym from public.docs where collection = 'honours' and (data->>'year') ~ '^\d{4}$'),
h as (
  select hr.id, hr.data from public.docs hr where hr.collection = 'hrounds'
    and not exists (select 1 from tr where tr.id = hr.data->>'tripId')
    and not exists (select 1 from hon where hon.id = hr.data->>'honId')
    and not exists (select 1 from tr where (tr.data->>'start') ~ '^\d{4}-\d{2}-\d{2}' and (tr.data->>'end') ~ '^\d{4}-\d{2}-\d{2}'
                     and left(hr.data->>'date',10) between left(tr.data->>'start',10) and left(tr.data->>'end',10))
    and not exists (select 1 from hon where hon.ym = left(hr.data->>'date',7))
    and not exists (select 1 from tr where (tr.data->>'approxDates')::boolean and left(tr.data->>'start',7) = left(hr.data->>'date',7))
)
select 'unlinked' as what, split_part(coalesce(p.data->>'name','?'),' ',1) as golfer, left(h.data->>'date',10) as date, count(*) as n
  from h left join public.docs p on p.collection = 'players' and p.id = h.data->>'pid' group by 2,3
union all select 'honours trip', null, ym, count(*) from hon where ym < '2019' group by ym
order by 1 desc, 3;
