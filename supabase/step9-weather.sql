







-- =====================================================================
-- The Clubhouse: weather every 15 minutes
-- Paste into Supabase > SQL Editor > New query, then Run. Safe to re-run.
-- (Also included in schema.sql for new projects.)
--
-- Every 15 minutes this calls the `weather` Edge Function, which only does
-- work that is due: refreshing forecasts more than 3 hours old, and posting
-- each round's pre-round advice once, about 2 hours before the first tee.
-- =====================================================================

create extension if not exists pg_net;
create extension if not exists pg_cron;

select cron.unschedule('clubhouse-weather')
  where exists (select 1 from cron.job where jobname = 'clubhouse-weather');

select cron.schedule('clubhouse-weather', '*/15 * * * *', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/weather',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);








