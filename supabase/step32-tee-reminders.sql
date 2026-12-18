-- ---------- Step 32: Social tee time reminders ----------
-- Every hour, asks the push function to send "Golf tomorrow" reminders.
-- It only sends between 6pm and 7pm Sydney time, once per planned round.
create extension if not exists pg_cron;

select cron.unschedule('clubhouse-tee-reminders')
  where exists (select 1 from cron.job where jobname = 'clubhouse-tee-reminders');

select cron.schedule('clubhouse-tee-reminders', '7 * * * *', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/push',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{"kind": "tees"}'::jsonb,
    timeout_milliseconds := 60000
  );
$$);
