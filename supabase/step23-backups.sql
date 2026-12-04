-- ---------- Step 23: weekly backups ----------
-- A private Storage bucket for backups (no policies, so only the server can read or write it),
-- and a weekly job that asks the `backup` function to make one. The function skips it if the
-- last backup is under 6 days old, keeps the newest 12, and owners download them in More > Owners > Settings.
insert into storage.buckets (id, name, public) values ('backups', 'backups', false)
on conflict (id) do update set public = false;

create extension if not exists pg_net;
create extension if not exists pg_cron;
select cron.unschedule('clubhouse-backup')
  where exists (select 1 from cron.job where jobname = 'clubhouse-backup');
-- Mondays about 3:17am Sydney time (Sunday 16:17 UTC)
select cron.schedule('clubhouse-backup', '17 16 * * 0', $$
  select net.http_post(
    url := 'https://lbllimydqbxkssyzdfko.supabase.co/functions/v1/backup',
    headers := '{"Content-Type": "application/json"}'::jsonb,
    body := '{}'::jsonb,
    timeout_milliseconds := 120000
  );
$$);
