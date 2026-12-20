-- Step 40 (one-off, safe to run again):
-- 1. Adds the past trip "Magenta & The Hunter 2015" (17 May 2015) and links Rob's historic round from that day to it,
--    so it stays trip history and counts towards his handicap.
-- 2. Moves the two historic rounds entered on 20 Dec 2026 with no trip (Doug's and Scott's) into social rounds.
-- Stops without changing anything if it doesn't find exactly what it expects. Shows counts only.
do $$
declare rob_h text; rob_p text; n int; moved int;
begin
  select count(*), min(h.id), min(h.data->>'pid') into n, rob_h, rob_p
    from public.docs h join public.docs p on p.collection = 'players' and p.id = h.data->>'pid'
   where h.collection = 'hrounds' and left(h.data->>'date',10) = '2015-05-17' and p.data->>'name' ilike 'rob%';
  if n <> 1 then raise exception 'Expected one 2015-05-17 historic round for Rob, found %', n; end if;

  insert into public.docs (collection, id, data) values ('trips', 't2015may', jsonb_build_object(
    'name','Magenta & The Hunter 2015','venue','Magenta & Hunter Valley','state','NSW','country','Australia',
    'start','2015-05-17','end','2015-05-17','players',jsonb_build_array(rob_p),'rounds','[]'::jsonb,
    'status','complete','imported',true,'importedAt',(extract(epoch from now())*1000)::bigint,'allowance',100,'hcpMethod','combo',
    'adj','{}'::jsonb,'created',(extract(epoch from now())*1000)::bigint))
  on conflict (collection, id) do nothing;
  update public.docs set data = data || '{"tripId":"t2015may"}'::jsonb, updated_at = now()
   where collection = 'hrounds' and id = rob_h and coalesce(data->>'tripId','') <> 't2015may';

  insert into public.docs (collection, id, data)
  select 'social', 'hr_' || h.id,
         (h.data - 'holes' - 'par' - 'tripId' - 'honId') || jsonb_build_object(
           'gross', coalesce(h.data->'gross', h.data->'ags'),
           'par', case when jsonb_typeof(h.data->'par') = 'array' then (select to_jsonb(sum(v::numeric)) from jsonb_array_elements_text(h.data->'par') v where v ~ '^\d+$') else null end,
           'histHoles', coalesce(h.data->'holes','null'::jsonb), 'histPar', coalesce(h.data->'par','null'::jsonb),
           'ts', (extract(epoch from now())*1000)::bigint, 'fromHistoric', true)
    from public.docs h join public.docs p on p.collection = 'players' and p.id = h.data->>'pid'
   where h.collection = 'hrounds' and left(h.data->>'date',10) = '2026-12-20'
     and split_part(p.data->>'name',' ',1) in ('Doug','Scott')
     and not exists (select 1 from public.docs t where t.collection = 'trips' and t.id = h.data->>'tripId')
  on conflict (collection, id) do nothing;
  get diagnostics moved = row_count;
  delete from public.docs h where h.collection = 'hrounds'
     and exists (select 1 from public.docs s where s.collection = 'social' and s.id = 'hr_' || h.id);
  raise notice 'Moved to social: %', moved;
end $$;
select (select count(*) from public.docs where collection = 'trips' and id = 't2015may') as trip_2015_added,
       (select count(*) from public.docs where collection = 'hrounds' and data->>'tripId' = 't2015may') as rounds_linked_to_2015,
       (select count(*) from public.docs where collection = 'social' and (data->>'fromHistoric')::boolean) as moved_to_social;
