-- Step 44 (read-only): Claude calls per day since 20 Dec, and how many finished (got an answer back).
-- Shows dates and counts only. Changes nothing.
select to_char(date_trunc('day', at), 'YYYY-MM-DD') as day,
       count(*) as calls,
       count(cost_usd) as answered
from public.claude_calls
where at >= '2026-12-20'
group by 1 order by 1;
