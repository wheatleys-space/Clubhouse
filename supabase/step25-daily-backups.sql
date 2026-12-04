-- ---------- Step 25: backups every day ----------
-- The backup job now runs daily (about 3:17am Sydney). Each run makes the weekly full backup when
-- it's due, and a backup of any comp with a trip from a week before it starts until a day after it ends.
-- Backups after big moments (rounds, Calcutta, bets, poker, payments) come from the app.
create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.unschedule('clubhouse-backup')
  where exists (select 1 from cron.job where jobname = 'clubhouse-backup');
select cron.schedule('clubhouse-backup', '17 16 * * *', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/backup',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$$);
