-- Step 33 (one-off, safe to run again): make Dave Wheatley trip manager of every Manly Masters trip
-- that started before Canberra Mar 2027. Canberra and later trips keep their own trip manager.
-- It stops without changing anything unless it finds exactly one Dave Wheatley and one Canberra Mar 2027.
do $$
declare dave text; n_dave int; cbr date; n_cbr int; n int;
begin
  select count(*), min(id) into n_dave, dave from public.docs
   where collection = 'players' and data->>'name' ilike 'dave%wheatley%';
  if n_dave <> 1 then raise exception 'Expected one Dave Wheatley in players, found %', n_dave; end if;
  select count(*), min((data->>'start')::date) into n_cbr, cbr from public.docs
   where collection = 'trips' and data->>'name' ilike 'canberra%2027%' and data->>'start' ~ '^\d{4}-\d{2}-\d{2}$';
  if n_cbr <> 1 then raise exception 'Expected one Canberra 2027 trip, found %', n_cbr; end if;
  update public.docs set data = jsonb_set(data, '{tm}', to_jsonb(dave)), updated_at = now()
   where collection = 'trips' and coalesce((data->>'virtual')::boolean, false) = false
     and data->>'start' ~ '^\d{4}-\d{2}-\d{2}$' and (data->>'start')::date < cbr
     and coalesce(data->>'tm', '') <> dave;
  get diagnostics n = row_count;
  raise notice 'Trips updated: %', n;
end $$;
select count(*) as trips_before_canberra_with_dave_as_trip_manager from public.docs d
 where d.collection = 'trips' and d.data->>'start' ~ '^\d{4}-\d{2}-\d{2}$'
   and (d.data->>'start')::date < (select min((data->>'start')::date) from public.docs where collection = 'trips' and data->>'name' ilike 'canberra%2027%')
   and d.data->>'tm' = (select min(id) from public.docs where collection = 'players' and data->>'name' ilike 'dave%wheatley%');
