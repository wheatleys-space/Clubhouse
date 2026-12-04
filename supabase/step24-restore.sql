-- ---------- Step 24: restore from a backup ----------
-- Owners restore in More > Owners > Settings > Backups. The backup function checks they're an owner,
-- makes a safety backup of how things are now, then calls restore_docs with the backup's records.
-- restore_docs puts one comp (or everything) back exactly as it was, in one go: records added since
-- are removed, changed ones put back, deleted ones returned. Test mode copies and who has access
-- (allowed users, owners) are never touched. Restored chat messages don't send notifications.

-- Which collections a restore covers: '' is Manly Masters, 'c_xxx_' another comp, 'all' everything.
create or replace function public.restore_in_scope(p_coll text, p_scope text) returns boolean
language sql immutable as $$
  select case
    when p_coll ~ '^(c_[a-z0-9]+_)?t_' then false            -- Test mode copies
    when p_scope = 'all' then true
    when p_scope = '' then p_coll !~ '^c_' and p_coll <> 'comps'
    else left(p_coll, length(p_scope)) = p_scope
  end $$;

create or replace function public.restore_docs(p_scope text, p_docs jsonb) returns json
language plpgsql security definer set search_path = public as $$
declare n_del int; n_put int; n_all int;
begin
  if p_scope is null or not (p_scope = 'all' or p_scope ~ '^(c_[a-z0-9]{1,40}_)?$') then raise exception 'Unknown comp'; end if;
  if jsonb_typeof(p_docs) <> 'array' then raise exception 'Not a Clubhouse backup'; end if;
  perform set_config('clubhouse.restoring', '1', true);      -- no chat notifications for restored messages
  create temp table _r on commit drop as
    select e ->> 'collection' as c, e ->> 'id' as i, coalesce(e -> 'data', '{}'::jsonb) as d
      from jsonb_array_elements(p_docs) e
     where e ->> 'collection' is not null and e ->> 'id' is not null and public.restore_in_scope(e ->> 'collection', p_scope);
  select count(*) into n_all from _r;
  delete from public.docs x
   where public.restore_in_scope(x.collection, p_scope)
     and not exists (select 1 from _r where _r.c = x.collection and _r.i = x.id);
  get diagnostics n_del = row_count;
  insert into public.docs (collection, id, data, updated_at)
  select c, i, d, now() from _r
  on conflict (collection, id) do update set data = excluded.data, updated_at = now()
   where public.docs.data is distinct from excluded.data;
  get diagnostics n_put = row_count;
  return json_build_object('records', n_all, 'removed', n_del, 'put_back', n_put);
end $$;
revoke all on function public.restore_docs(text, jsonb) from public, anon, authenticated;
grant execute on function public.restore_docs(text, jsonb) to service_role;

-- Chat notifications skip restored messages.
create or replace function public.docs_push() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if current_setting('clubhouse.restoring', true) = '1' then return null; end if;
  if new.collection !~ 'messages$' or new.collection ~ '(^|_)t_' then return null; end if;
  perform net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/push',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := jsonb_build_object('kind', 'message', 'collection', new.collection, 'id', new.id),
    timeout_milliseconds := 30000);
  return null;
end $$;
