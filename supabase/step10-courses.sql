







-- =====================================================================
-- The Clubhouse: course lookup cache
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
-- =====================================================================

-- Scorecards found by course lookup, so each course is only paid for once.
create table if not exists public.course_cache (
  key         text primary key,
  result      jsonb not null,
  created_at  timestamptz not null default now()
);
alter table public.course_cache enable row level security;
-- No policies: only the `course` Edge Function (server key) reads and writes it.
grant all on public.course_cache to service_role;








