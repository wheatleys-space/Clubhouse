-- Step 38 (read-only): what was saved in the last 2 days, by collection and golfer first name. Counts only. Changes nothing.
select d.collection, split_part(coalesce(p.data->>'name', '(none)'), ' ', 1) as golfer, count(*) as saved
  from public.docs d left join public.docs p on p.collection = 'players' and p.id = d.data->>'pid'
 where d.collection in ('social','scores','hrounds','honours') and d.updated_at > now() - interval '2 days'
 group by 1, 2 order by 1, 3 desc;
