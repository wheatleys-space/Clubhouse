-- ---------- Owners can make someone an owner, or stop them being one, from More > Owners ----------
-- There must always be at least one owner, and you can't remove yourself.
create or replace function public.owner_set(p_email text, p_owner boolean) returns void
language plpgsql security definer set search_path = public as $$
declare e text := lower(trim(coalesce(p_email, '')));
begin
  if not public.is_owner() then raise exception 'Only the app owner can do this' using errcode = '42501'; end if;
  if e !~ '^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$' then raise exception 'That doesn''t look like an email address'; end if;
  if not coalesce(p_owner, false) then
    if e = lower(coalesce(auth.jwt() ->> 'email', '')) then raise exception 'You can''t remove yourself as an owner. Ask another owner to do it.'; end if;
    if (select count(*) from public.allowed_users where is_owner and email <> e) < 1 then raise exception 'There must always be at least one owner'; end if;
    update public.allowed_users set is_owner = false where email = e;
  else
    insert into public.allowed_users (email, is_owner) values (e, true)
    on conflict (email) do update set is_owner = true;
    update public.access_requests set status = 'approved', decided_at = now() where email = e and status = 'pending';
  end if;
end $$;
revoke all on function public.owner_set(text, boolean) from public, anon;
grant execute on function public.owner_set(text, boolean) to authenticated;
