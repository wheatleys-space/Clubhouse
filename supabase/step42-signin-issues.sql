-- Step 42 (safe to run again): a private log of sign-in problems, so the owner can see who couldn't get a code and why,
-- without anyone having to send screenshots. Only the sign-in function writes to it; only owners can read it.
create table if not exists public.signin_issues (
  id     bigserial primary key,
  at     timestamptz not null default now(),
  email  text not null,
  stage  text not null,
  detail text
);
alter table public.signin_issues enable row level security;
revoke all on public.signin_issues from public, anon, authenticated;
create index if not exists signin_issues_at on public.signin_issues (at desc);

create or replace function public.signin_issues_recent() returns json
language sql stable security definer set search_path = public as $$
  select case when public.is_owner() then coalesce((
    select json_agg(json_build_object('at', at, 'email', email, 'stage', stage, 'detail', detail) order by at desc)
      from (select * from public.signin_issues where at > now() - interval '14 days' order by at desc limit 50) x), '[]'::json)
  else '[]'::json end
$$;
revoke all on function public.signin_issues_recent() from public, anon;
grant execute on function public.signin_issues_recent() to authenticated;
select 'ok' as signin_issues_ready;
