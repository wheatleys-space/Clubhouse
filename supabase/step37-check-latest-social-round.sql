-- Step 37 (read-only): the sandbagger check for Scott's most recently entered social round.
-- Shows only numbers (no names, notes or dates beyond the round date). Changes nothing.
with p as (select id, data from public.docs where collection = 'players' and (data->>'name' ilike '%scott%' or data->>'nick' ilike '%scott%')),
r as (
  select s.data, p.data as pd, row_number() over (partition by p.id order by coalesce((s.data->>'ts')::bigint,0) desc) as n
    from public.docs s join p on s.data->>'pid' = p.id where s.collection = 'social'
)
select (select count(*) from p) as players_matched, data->>'date' as round_date, data->>'gross' as gross, data->>'ags' as adjusted_gross, data->>'rating' as rating, data->>'slope' as slope,
       data->>'pts' as points, coalesce(data->>'virtual', data->>'kind', '') as kind,
       round((113.0 / coalesce(nullif(data->>'slope','')::numeric,113)) * (coalesce(nullif(data->>'ags','')::numeric, nullif(data->>'gross','')::numeric) - nullif(data->>'rating','')::numeric), 1) as played_to,
       pd->>'ga' as ga_handicap, pd->>'other' as other_handicap,
       (coalesce((data->>'ts')::bigint,0) > coalesce(nullif(pd->>'sbReviewed','')::bigint,0)) as newer_than_last_review
  from r where n = 1
union all select (select count(*) from p), 'no social rounds found', null, null, null, null, null, null, null, null, null, null where not exists (select 1 from r);
