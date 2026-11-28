/*
  Public settings for The Clubhouse web app.

  These two values are SAFE to commit: the anon key is designed to be public,
  and the database is protected by row-level security (see supabase/schema.sql).

  NEVER put the Claude API key or the Supabase service_role key here.
  Those live only in Supabase secrets.

  Leave both empty to run in local mode (data stays on this phone only).
*/
window.CLUBHOUSE_CONFIG = {
  SUPABASE_URL: '',
  SUPABASE_ANON_KEY: ''
};
