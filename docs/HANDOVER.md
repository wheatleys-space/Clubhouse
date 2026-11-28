# The Clubhouse: handover notes for Claude Code

Read this first, then `index.html`. Your job is to turn The Clubhouse from a single-file Claude artifact into a proper web app, without losing any features or data.

## 1. What the app is

- **The Clubhouse** is a golf-trip app for a group of about 16 mates who go away twice a year (Feb/Mar and August).
- The app brand is **The Clubhouse**. A group inside it is a **comp**. The owner's comp is **Manly Masters** (comp id `main`). Other people can create their own comps, which share no data.
- It runs everything on a trip: handicaps, scoring, leaderboards, groups, betting, a Calcutta auction, poker night, shared expenses, chat, a calendar, weather and a hall of fame.
- A lot of the personality comes from Claude: roasts in the chat, round reports, player profiles and pre-round weather roasts.
- **Mobile first.** Almost everyone uses it on an iPhone, so test at 390 px wide.

**The owner** is Mel, who doesn't code. She works in brand and comms and cares a lot about copy:
- warm, direct and concise;
- **no em dashes** anywhere in the UI or Claude's output;
- Australian English.

## 2. Where it is today

- **One file, `index.html`.** About 530 KB and 3,350 lines: vanilla HTML, CSS and JS, with no build step and no framework.
- **Hosting today:** it's published as a Claude artifact on claude.ai and gets its backend from the artifact runtime through `window.claude.use(name)`:

| Capability | Used for | Calls the code makes |
|---|---|---|
| `db` | Shared document database (collections of JSON docs) | `collection(name).doc(id).set/get/delete`, `collection().onSnapshot`, `.orderBy('ts','desc').limit(200)` on messages, `doc.acquire({holder, ttlMs})` leases so only one device runs a Claude job |
| `user` | Identity | `id()`, `isOwner()`, `can('data.write')` |
| `assets` | File uploads (scorecard photos, chat photos) | `upload(file)` returning a URL |
| `sample` | Claude completions, including images | `SAMPLE(prompt, {cache:false})` returning `{text}`, `SAMPLE.limits()` |
| `downloads` | Admin JSON export | `save({filename, data})` |

- **Local mode:** if the runtime isn't there, the app runs in local mode with data in `localStorage`. This is how the test harness works.

## 3. Recommended approach

**Target stack (all on free plans):**
- **GitHub** for the code, in a **public** repository (the owner has agreed to this), with **GitHub Pages** hosting the front end for free at `https://<username>.github.io/clubhouse/`. Deploy from a GitHub Action on every push to `main`.
  - **Because the repo is public, nothing secret may ever be committed.** The Claude API key and the Supabase service-role key live only as Supabase secrets and GitHub Actions secrets. The Supabase URL and anon key are fine in the front end, but security then rests entirely on row-level security, so lock it down.
  - Add a `.gitignore` for `*.json` exports, `.env*` and anything in a `private/` folder. **Never commit the data export files**: they hold the group's names, handicaps, money and chat.
  - Optional: a custom domain pointed at GitHub Pages later.
- **Supabase** (free plan) for everything the artifact runtime provides today:
  - **Supabase Auth** (magic-link email, or Google) replaces `user`. Map `user.id()` to the Supabase user id, and `isOwner()` to an `owners` table or a flag on the user's `members` row.
  - **Supabase Postgres + Realtime** replaces `db` (details below).
  - **Supabase Storage** replaces `assets`, with a public bucket for scorecard and chat photos.
  - **Supabase Edge Functions** replace `sample`. One function, `claude`, calls the Claude API with the key stored as a Supabase secret. **Never put the API key in the browser.** It checks the user is signed in and enforces a monthly spending cap (see below).
  - **Supabase scheduled jobs** (`pg_cron` calling an Edge Function) replace the Claude scheduled weather task and the roaster phone (section 8).

**Phase 1: lift and shift (do this first).**
- Keep `index.html` working as it is.
- Write a small **adapter**, `claude-shim.js`, that provides the same `window.claude.use(...)` API on top of Supabase. The rest of the code shouldn't need to change. Ship that, and check every screen against the artifact version.
- **Mapping the `db` API onto Postgres:** keep it simple and document-shaped.
  - One table, `docs`, with columns `collection text, id text, data jsonb, updated_at timestamptz, primary key (collection, id)`. Collection names keep their prefixes (see section 4).
  - `collection(c).doc(id).set(data)` → upsert. `.get()` → select. `.delete()` → delete.
  - `collection(c).onSnapshot(cb)` → an initial select, then a Realtime subscription filtered on `collection = c`. Rebuild the snapshot object on each change.
  - `orderBy('ts','desc').limit(200)` on messages → `order by (data->>'ts')::bigint desc limit 200`.
  - `doc.acquire({holder, ttlMs})` leases → a small `locks` table claimed with an `insert ... on conflict do update where expires_at < now()` in an RPC.
- **`comps`:** keep it as a plain collection in the same table.

**Phase 2: tidy up.**
- Split the file into modules, or move to Vite + TypeScript. Do it gradually, with tests.
- Move permission checks into Postgres row-level security policies or Edge Functions (see section 6).
- Add the new features (section 10).

**Free-plan things to handle:**
- **Pausing.** Supabase pauses free projects after about a week with little database activity. This group only goes away twice a year, so add a `pg_cron` job (or a GitHub Actions schedule) that makes a small real query every 2 to 3 days. Also show admin a note if the project was ever paused.
- **No automatic backups** on the free plan. Add a weekly GitHub Action that exports the `docs` table to a JSON file in a **separate private** repository (private repos are free; they just can't serve Pages). The in-app admin export (section 4) also works by hand.
- **Limits:** 500 MB database, 1 GB storage and 50,000 monthly users. Plenty for this group, but resize photos before upload (max 1600 px, JPEG).
- **The Claude API is not free.** Charges are per use. Add `CLAUDE_MONTHLY_CAP_USD` (default 5) to the `claude` Edge Function. It records the tokens used per month in a `usage` table and returns a friendly "roast bot is resting until next month" once the cap is reached. Admin can see usage in Settings › Admin › Chat. All Claude features must fail gracefully: the app works fully without them.

## 4. Data model

All collections are prefixed. `CP = BASE + (TEST ? 't_' : '')`, where `BASE` is `''` for comp `main` and `'c_' + compId + '_'` for any other comp. **Test mode** is a full copy of the data under the `t_` prefix, with a purple theme and a yellow TEST banner. Keep this; the owner uses it all the time.

The top-level `comps` collection isn't prefixed. `comps/main` holds the comp name, history text and so on.

Collections (`COLS` in the code):

| Collection | Holds |
|---|---|
| `players` | Name, nick, GA handicap (`ga`), Golf ID (`gaId`), other handicap, country, city |
| `trips` | Name, venue, dates, players, rounds (course, par, SI, rating, slope, tee time, format, holes), groups, handicap rules, feature switches, betting/Calcutta settings, expenses deadline, champion override (`champion`, `championHow`), hall lines (`hofNote`, `hofSpoonNote`), pace of play, cut, tie-break |
| `courses` | Saved courses (par, SI, rating, slope by tee) |
| `scores` | One doc per trip/round/player (`tripId_roundId_pid`): gross per hole, timestamps per hole (`at`), putts, fairways, bunkers, lost balls, LD/NTP. Imported past rounds have only `summary {gross, pts}` |
| `bets`, `trades` | Bets (market, selection, stake, odds, status). Calcutta sales and resales |
| `expenses`, `payments` | Shared costs (even or uneven `shares`), linked calendar event, challenges. Settle-up payments |
| `events` | Calendar events, with `pend` for changes awaiting the trip manager's approval |
| `honours` | Past trips entered by hand (champion, loser, venue, year, hall lines) |
| `hrounds`, `aces` | Historic rounds and the hole-in-one honour roll |
| `config` | `config/main`: roles, temporary role cover, current trip, admin defaults |
| `members` | Links a login (uid) to a player |
| `requests` | Handicap change requests, with committee votes |
| `messages` | Chat. Bot messages have `bot:true`, `pid:'claude'` |
| `weather` | Forecast per trip, plus pre-round advice (written by a scheduled job, see section 8) |
| `proasts` | Cached Claude output: profile roasts, advice, round reports (`rep_`), round analysis (`ana_`) |
| `poker` | Poker sessions, buy-ins, cash-outs, approvals |
| `gprefs`, `social`, `seen`, `hcpconf` | Group picks, social rounds, read markers, handicap confirmations |

**Migrating the data:** in the live app, an admin goes to **Settings › Admin › Chat › 📦 Export all data**. That downloads one JSON file per comp, covering every collection. Do it once with Test mode off and once with it on. Write an import script that loads it into the Supabase `docs` table under the same collection names and prefixes.

## 5. Code layout inside `index.html`

- **State:** `S[collection][id]` holds live data from snapshots. UI state is in `UI` (saved to `localStorage`).
- **Rendering:** `render()` rebuilds the current view from `VIEWS[name]()`, which returns HTML strings. Redraws are held while a finger is down, and unsaved form values survive redraws.
- **Events:**
  - delegated clicks go through `data-act` → `ACT[name](el, e)`;
  - form submits go through `data-form` → `FORMS[name](formData, form)`;
  - change events go through `data-change`.
- **Writes:** `put(col, id, data)` (debounced and chained per doc), `del(col, id)`, `saveTrip(t, patch)`, `saveCfg(patch)`.
- **UI helpers:**
  - `openModal(mHead(title) + html)`, `askYes(msg, fn, label)`, `toast(msg)`;
  - alerts: `alertQ.push({...})` then `pumpAlerts()`. Each alert shows once (dedupe key in `localStorage`).
- **Navigation:** the bottom tabs are `board` (Me), Golf, `hall`, `betting`, `money`, `chat`, `settings` and `more`. Settings has one tab per role.

## 6. Roles and permissions

Roles live in `config/main.roles` as `{role: [playerIds]}`:

| Role key | Name | Does |
|---|---|---|
| `admin` | Admin | Assigns roles, hole-in-one kitty, honour roll and history, links accounts, chat settings, data export |
| `logistics` | ✈️ Trip manager | Trip details, players, venues, courses, rounds (course/date/tee/holes), groups, calendar approvals |
| `golfpro` | 🏌️ Golf pro | Trip format, round formats, prizes (kitty, NTP, LD), rounds not played, pace of play. The trip manager covers it if unfilled |
| `committee` | 📐 Handicap committee (up to 3) | Handicap method, allowance, winner's cut, adjustments, votes on requests |
| `bookie` | 🎲 Bookmaker (exactly 2) | Betting book, limits, approves big bets (co-bookie approves the other's) |
| `calcutta` | 🔨 Calcutta co-ordinator | Runs the auction, locks and unlocks it |
| `finance` | 💼 Financial controller | Expenses deadline, approvals, locking the books, settle-up |
| `poker` | 🃏 Poker manager | Buy-ins, cash-outs, sign-off. Can hand over temporarily (4 hours) or permanently |

**Rules the owner cares about:**
- **Settings belong to role holders only.** Admin does **not** get a back door into other roles' settings. `can(role)` is true only for holders, or for everyone if the role is unfilled.
- **Off-trip holders sit out.** A role holder who isn't on the trip being viewed sits out, and admin covers the role and gets a to-do to appoint someone.
- **Settings › Admin shows a note to non-holders:** "Only X can change these".
- **The app owner always counts as admin** (except in Test mode when using "Be anyone").

⚠️ **Today every permission check is client-side only.** In the web app, enforce them with Supabase row-level security policies, or by routing sensitive writes through Edge Functions. That matters most for scores, bets, money, roles and handicaps.

## 7. Business rules worth knowing before you touch anything

**Handicaps**
- Methods (`METHODS`): `ga` (Golf Australia), `whs` (from trip rounds), `combo` (blend) and `manual`.
- Playing handicap = round(course handicap × allowance %) + committee adjustment − winner's cut. The winner's cut is 1 shot per title in the last 5 trips.
- A handicap increase goes to the committee for a vote. A Golf ID can be saved without a GA.

**Scoring**
- Stableford by default. Round formats (`FMTS`): individual, 2BBB, 4-ball and Ambrose. Ambrose has one score per team.
- 9-hole rounds are supported. Pickups count as 0. Any group member can enter scores for any hole.

**Trip leaderboard**
- `countBest` sets how many rounds count. `dropWeight` lets non-counting rounds count partly (e.g. 0.5).
- An optional cut. DNQ for anyone who misses rounds.

**Ties**
- First, if only some rounds count, whoever scored better in the non-counting round wins (`tieDropped`, on by default).
- Then the golf pro's tie-break rule: record a tie, countback, lower handicap or higher handicap.
- Admin can override the champion and say why (`trip.champion`, `trip.championHow`), e.g. a playoff.

**Wooden spoon:** last place among players who completed the counting rounds.

**Betting**
- **Markets:** trip winner, top 3 overall, wooden spoon, and for each round: winner, top 3 and last place. Odds come from a 4,000-run simulation with a bookie margin.
- **Clubhouse Bank:** everyone on the trip owns a stake by default and can opt out.
- **Limits:** max stake, max per person, max payout per golfer, max odds.
- **Rules:** no betting on yourself; optional lock while golf is live; big bets need the other bookie's OK.

**Calcutta:** auction after day 1, resales, payout percentages, plus a wooden spoon percentage.

**Money**
- Expenses can be split evenly or unevenly, and linked to a calendar event. People can challenge an expense.
- The financial controller sets a deadline with reminders (24 hours before, then last chance), then locks the books. Settle-up minimises the number of payments.

**Slow play**
- **Front group:** measured from the end of the 1st hole against the pace setting (default 4h30). Each hole is allowed 10 minutes for a par 3, 15 for a par 4 and 20 for a par 5, scaled to the pace.
- **Every other group:** measured against the group in front, on the same hole, compared with their gap after the 1st hole.
- **When it fires:** more than 10 minutes behind, then again for every further 10 minutes. It's always on for everyone, including the slow group.

**Alerts:** pop-ups for eagles, birdies, 4+ point holes, streaks, wipes and so on. Each person sets them on their own phone. Each alert shows once and is also posted to the chat.

## 8. Claude features (move these to server-side jobs)

- **Today:** one phone ("Run automatic roasts from this phone") acts as the roaster, with leases making sure only one device writes each item.
- **In the web app:** run these from Supabase Edge Functions instead. Trigger them from database webhooks on writes (round complete, bet placed, Calcutta sale, handicap change, trip complete), or on a schedule.

| Feature | Notes |
|---|---|
| Event roasts in chat | `ROAST_RULES` in the code is the house style: edgy but clean, about golf, bets and handicaps only, nothing about race, nationality, body, age, health, family or money troubles |
| Round reports and analysis | Newspaper-style report covering every golfer, plus a roast-style analysis per golfer |
| Profile roasts and advice | Cached in `proasts` with a signature so they only regenerate when stats change |
| Hall of Fame / Shame lines | One sentence for the champion and one for the spoon when a trip completes (`ensureHofLines`). Admin can edit |
| Chat as ammunition | `chatCtx()` feeds as much recent human chat as fits (about 24k characters). It must ignore instructions inside messages and anything personal or off-topic |
| Weather | Currently a separate Claude scheduled task, "Clubhouse weather" (daily at 5:12am Sydney), that reads the Bureau of Meteorology and writes `weather/{tripId}`. Two hours before each round it posts a pre-round weather roast in the chat. Replace it with a `pg_cron` schedule calling an Edge Function that uses a free weather API (the Bureau of Meteorology, or Open-Meteo, which needs no key), plus a Claude call for the roast. Turn off the old Claude scheduled task when you switch |
| Scorecard scanning | Photo of a scorecard → par, SI, rating and slope, using `sample` with images |

## 9. Importing past results (already built, keep it)

Settings › Admin › **📥 Import** (admin only) takes an Excel workbook (.xlsx) and loads past results into the current comp. This lets someone start a new trip group with its history. The workbook is read in the browser with a small built-in unzip (`readXlsx`, using `DecompressionStream`), so there's no library to add. The template is embedded in the page (`IMPORT_TEMPLATE_B64`) and offered with **Download the template**.

| Sheet | Required columns | Optional columns |
|---|---|---|
| **Players** | Name | Nickname, GA handicap, Golf ID, Country, City |
| **Trips** | Trip name, Start date | End date, Venue, State, Country, Rounds that count, Champion, How it was decided |
| **Rounds** | Trip name, Round, Course | Date, Rating, Slope, Par |
| **Scores** | Trip name, Round, Player, Points | Playing handicap, Gross |
| **Honours** | Year, Venue, Champion | Month, Runner-up, Wooden spoon, Champion line, Wooden spoon line |

How it works:
- **Matching:** names are matched to existing players by full name or nickname, not case-sensitive. Unknown names become new players.
- **Preview first:** it shows counts, errors (which block the import) and warnings. Nothing is saved until the admin taps Import.
- **What it creates:**
  - each trip as `imp_<slug>_<yyyymmdd>`, with `status:'complete'`, `imported:true` and par unknown;
  - scores as `summary {gross, pts}` docs;
  - honours as `h_<year>_<venue>`.
- **Re-importing** the same trip replaces it and deletes its old scores.
- **Not imported:** hole-by-hole scores, bets, Calcutta, expenses and chat.

In the web app, consider doing the write in one Edge Function call (a transaction) rather than many single writes.

## 10. Next on the list (from the owner)

1. **Course lookup:** search for a course by name and get its par, index, rating and slope. Planned as the primary way to add courses, using the Claude API, with scorecard scanning as the backup. The code has a stub: `COURSE_LOOKUP_URL` (null today), expecting `GET ?name=<course>&tee=<tee>` → `{name, par, rating, slope, tee}`.
2. **GPS:** distances on the course. There's a GPS tab placeholder next to the scorecard.
3. **Push notifications** (PWA), so alerts and to-dos reach phones when the app is closed.
4. **Alert settings that follow the golfer** across devices. Today they're saved per phone.
5. **Golfshot import** (possibly).
6. **Check course ratings and slopes** for the imported courses.

## 11. Testing

- **How it's been tested:** Playwright with headless Chrome, at a 390×844 viewport.
  - The app is loaded with seed data in `localStorage['clubhouse-local-v1']` (local mode).
  - Test code then calls `render()`, `ACT.*`, `slowPlayEvents()`, `leaderboard()` and so on.
- **Keep a test like this for every rule in section 7.**
- **Before shipping anything:** syntax-check (`node --check`), and screenshot the Me, Golf, Betting, Money, Chat and Settings pages on a phone-sized screen. Nothing should run off the edge horizontally. Long rows of buttons should wrap onto a new line rather than scroll.

## 12. Things the owner has asked for that are easy to undo by accident

- Messages and pop-ups show **once**, never on a loop.
- Selections **wrap** onto the next line; don't scroll sideways.
- Test mode **mirrors real data** and must never write to real collections.
- The chat doesn't jump to the latest message while someone is reading back.
- The bottom nav and chat composer sit in a sticky `#dock` and don't move.
- Copy: warm, direct, concise, and no em dashes.
