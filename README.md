# The Clubhouse

A golf-trip app for a group of mates: handicaps, scoring, leaderboards, betting, Calcutta, poker, money, chat and a hall of fame.

- **Live app:** GitHub Pages, published from `main` by `.github/workflows/pages.yml`
- **Backend:** Supabase (database, live updates, sign-in, photos, and the `claude` function)
- **Handover notes:** [`docs/HANDOVER.md`](docs/HANDOVER.md)
- **Setting it up:** [`docs/SETUP.md`](docs/SETUP.md)

## How it fits together (Phase 1)

`index.html` is the original app, almost untouched. It still calls `window.claude.use(...)` as it did when it was a Claude artifact. `claude-shim.js` provides that same API on top of Supabase:

| App asks for | Now comes from |
|---|---|
| `db` | Table `docs (collection, id, data jsonb)` plus Realtime, and `acquire_lock()` for leases |
| `user` | Supabase Auth (6-digit email code or magic link). Public sign-ups are off: the `signin` function makes accounts only for emails in `allowed_users` |
| `assets` | Storage bucket `clubhouse` (public) |
| `sample` | Edge Function `supabase/functions/claude`: approved users only, per-person hourly and daily limits, size limits, and an exact monthly cap |
| `downloads` | Normal browser download |

If `config.js` is empty, the shim does nothing and the app runs in local mode with data in `localStorage`.

## Files

| File | What it is |
|---|---|
| `index.html` | The app |
| `claude-shim.js` | The Supabase adapter |
| `config.js` | Supabase URL and anon key (public by design) |
| `import.html` | Owner-only page that loads the JSON exports from the old app |
| `supabase/schema.sql` | Tables, security rules, storage, keep-alive. Paste into the SQL Editor |
| `supabase/functions/claude/index.ts` | The only place the Claude API key is used |
| `supabase/functions/signin/index.ts` | Checks the approved list before a sign-in code is sent |
| `supabase/functions/course/index.ts` | Course lookup: Claude searches the web for a scorecard (par, stroke index, rating, slope per tee); cached 180 days |
| `supabase/functions/weather/index.ts` | Forecasts (Open-Meteo) and pre-round weather roasts, run every 15 minutes by pg_cron |
| `tests/shim.test.mjs` | `node tests/shim.test.mjs` runs local mode and the adapter against a fake Supabase |
| `gps.js` | The GPS tab: OpenStreetMap course maps, live distances, targets, shot measuring, saving greens |
| `tests/gps.test.mjs` | The GPS tab with a simulated position and a made-up mapped hole |
| `tests/db/protect.test.mjs` | The database rules (account links, chat, roles, change log) in an in-memory Postgres |

## What the database enforces

`supabase/step13-protect.sql` adds rules that hold even outside the app: you can only link your own login, and only to a player nobody else holds; you can only post in the chat as yourself or as the bot, and only change or delete your own messages; only admins, or the person holding a role, can change who holds it. Everything else (scores, bets, the Calcutta, money, poker, handicaps) is checked by the app and recorded in `change_log`, which the owner sees in Settings › Admin › Roles & members.

## Never commit

- The Claude API key or the Supabase `service_role` key. They live only in Supabase and GitHub secrets.
- Data exports (`*.json`). They hold the group's names, handicaps, money and chat. `.gitignore` blocks them.
