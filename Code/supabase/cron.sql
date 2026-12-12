-- Runs the app's timers on the live site (3-minute rounds, 24-hour follow-ups, daily jobs).
-- Vercel has no always-on process, so Supabase calls the app's /cron/tick every minute.
-- Run this ONCE in Supabase > SQL Editor, after the first Vercel deploy.
-- Replace the two values first:
--   YOUR-APP.vercel.app  -> your Vercel production domain (no https://, no slash at the end)
--   YOUR_CRON_SECRET     -> the same CRON_SECRET you set in Vercel's environment variables

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Running it again replaces the old schedule (same name).
select cron.schedule(
  'household-agent-tick',
  '* * * * *',
  $$
  select net.http_get(
    url := 'https://YOUR-APP.vercel.app/cron/tick',
    headers := jsonb_build_object('Authorization', 'Bearer YOUR_CRON_SECRET'),
    timeout_milliseconds := 30000
  );
  $$
);

-- Check it is working (after a minute or two): status_code should be 200.
--   select status_code, content, created from net._http_response order by created desc limit 5;
-- Stop it:
--   select cron.unschedule('household-agent-tick');
