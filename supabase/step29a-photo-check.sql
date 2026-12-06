-- Read-only check (changes nothing): can photos be read after step 29? Reports counts only.
select set_config('diag.base', json_build_object(
  'bucket_public', (select public from storage.buckets where id = 'clubhouse'),
  'objects', (select count(*) from storage.objects where bucket_id = 'clubhouse'),
  'by_prefix', (select json_object_agg(p, n) from (select split_part(name, '/', 1) || '/' || split_part(name, '/', 2) p, count(*) n from storage.objects where bucket_id = 'clubhouse' group by 1) x),
  'policies', (select json_agg(policyname || ':' || cmd) from pg_policies where schemaname = 'storage' and tablename = 'objects'),
  'img_prefixes', (select json_object_agg(p, n) from (select left(coalesce(data ->> 'img', ''), 9) || '@' || collection p, count(*) n from public.docs where data ? 'img' group by 1) y)
)::text, true);
select set_config('request.jwt.claims', json_build_object('sub', u.id, 'email', a.email, 'role', 'authenticated')::text, true),
       set_config('request.jwt.claim.sub', u.id::text, true)
  from public.allowed_users a join auth.users u on lower(u.email) = a.email where a.is_owner limit 1;
set local role authenticated;
select current_setting('diag.base')::json as base,
       (select count(*) from storage.objects where bucket_id = 'clubhouse') as owner_sees,
       public.is_owner() as is_owner, public.ch_my_scopes() as scopes;
