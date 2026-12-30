-- Step 46 (one-off, safe to run again): turn the "Hotel" entry on the Canberra Mar 2027 trip calendar
-- into a 30-minute hotel check-in, and add a matching 30-minute check-out on the last day.
--   Check-in:  day 1, 2pm or an hour after that day's golf finishes (4.5 hours after the tee time), whichever is later.
--   Check-out: last day, 10am or an hour before that day's golf, whichever is earlier.
-- It stops without changing anything unless it finds exactly one Canberra 2027 trip and one Hotel entry on it.
do $$
declare trip text; t jsonb; n int; hid text; h jsonb; fin time; first_tee time; cin time; cout time;
begin
  select count(*), min(id) into n, trip from public.docs where collection = 'trips' and data->>'name' ilike 'canberra%2027%';
  if n <> 1 then raise exception 'Expected one Canberra 2027 trip, found %', n; end if;
  select data into t from public.docs where collection = 'trips' and id = trip;
  select count(*), min(id) into n, hid from public.docs
   where collection = 'events' and data->>'tripId' = trip and (data->>'title' ilike 'hotel%' or data->>'kind' = 'checkin');
  if n <> 1 then raise exception 'Expected one hotel entry on the Canberra trip, found %', n; end if;
  select data into h from public.docs where collection = 'events' and id = hid;
  select max((r->>'tee')::time + interval '270 minutes') into fin from jsonb_array_elements(t->'rounds') r
   where r->>'date' = t->>'start' and r->>'tee' ~ '^\d\d:\d\d';
  select min((r->>'tee')::time) into first_tee from jsonb_array_elements(t->'rounds') r
   where r->>'date' = coalesce(t->>'end', t->>'start') and r->>'tee' ~ '^\d\d:\d\d';
  cin := greatest(time '14:00', coalesce(fin + interval '60 minutes', time '14:00'));
  cout := least(time '10:00', coalesce(first_tee - interval '60 minutes', time '10:00'));
  update public.docs set updated_at = now(), data = data || jsonb_build_object(
      'kind', 'checkin', 'title', 'Hotel check-in', 'date', t->>'start',
      'time', to_char(cin, 'HH24:MI'), 'end', to_char(cin + interval '30 minutes', 'HH24:MI'),
      'location', replace(coalesce(h->>'location', ''), 'Norhbourne', 'Northbourne'), 'pend', null)
   where collection = 'events' and id = hid;
  insert into public.docs (collection, id, data) values ('events', hid || 'out', jsonb_build_object(
      'tripId', trip, 'kind', 'checkout', 'title', 'Hotel check-out', 'date', coalesce(t->>'end', t->>'start'),
      'time', to_char(cout, 'HH24:MI'), 'end', to_char(cout + interval '30 minutes', 'HH24:MI'),
      'location', replace(coalesce(h->>'location', ''), 'Norhbourne', 'Northbourne'), 'notes', '', 'by', h->>'by'))
  on conflict (collection, id) do update set data = excluded.data, updated_at = now();
  raise notice 'Check-in % at %, check-out % at %', t->>'start', to_char(cin, 'HH24:MI'), coalesce(t->>'end', t->>'start'), to_char(cout, 'HH24:MI');
end $$;
select data->>'title' as entry, data->>'date' as day, data->>'time' as starts, data->>'end' as ends from public.docs
 where collection = 'events' and data->>'kind' in ('checkin', 'checkout')
   and data->>'tripId' = (select min(id) from public.docs where collection = 'trips' and data->>'name' ilike 'canberra%2027%')
 order by data->>'date';
