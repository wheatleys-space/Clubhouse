-- Read-only check (changes nothing): how the Hobart 2026 trip was scored.
with t as (
  select collection, id, data, left(collection, length(collection) - 5) as pre
  from public.docs where collection like '%trips' and data ->> 'name' ilike '%hobart%'
)
select json_agg(json_build_object(
  'trip', t.data ->> 'name', 'start', t.data ->> 'start', 'status', t.data ->> 'status',
  'countBest', t.data -> 'countBest', 'minRounds', t.data -> 'minRounds', 'dropWeight', t.data -> 'dropWeight', 'tieBreak', t.data -> 'tieBreak',
  'rounds', (select json_agg(coalesce(r ->> 'day', r ->> 'name') || ' ' || coalesce(r ->> 'format', 'individual')) from jsonb_array_elements(coalesce(t.data -> 'rounds', '[]'::jsonb)) r),
  'players', (select json_agg(coalesce(p.data ->> 'nick', p.data ->> 'name', x)) from jsonb_array_elements_text(coalesce(t.data -> 'players', '[]'::jsonb)) x left join public.docs p on p.collection = t.pre || 'players' and p.id = x),
  'notPlayed', (select json_object_agg(coalesce(p.data ->> 'name', k), jsonb_array_length(v)) from jsonb_each(coalesce(t.data -> 'notPlayed', '{}'::jsonb)) e(k, v) left join public.docs p on p.collection = t.pre || 'players' and p.id = k where jsonb_array_length(v) > 0)
)) as hobart from t;
