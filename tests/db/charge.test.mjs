// Tests supabase/step15-claude-charge.sql in an in-memory Postgres (PGlite).
// Run: node tests/db/charge.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const db = new PGlite();
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

await db.exec(`
create schema auth;
create table auth.users (id uuid primary key, email text);
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create role authenticated; create role anon;
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text, player_id text);
create table public.docs (collection text not null, id text not null, data jsonb not null default '{}', primary key (collection, id));
create table public.claude_calls (id bigint generated always as identity primary key, email text not null, at timestamptz not null default now(), reserved_usd numeric(10,4) not null, cost_usd numeric(10,4));
create function public.is_allowed() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))) $$;
insert into public.allowed_users values ('mel@x.com', true, null, null), ('dan@x.com', false, null, 'p_dan'), ('sam@x.com', false, null, null);
insert into auth.users values ('00000000-0000-0000-0000-000000000001', 'mel@x.com'), ('00000000-0000-0000-0000-000000000003', 'sam@x.com');
insert into public.docs values ('members', '00000000-0000-0000-0000-000000000001', '{"playerId":"p_mel"}');
insert into public.claude_calls (email, at, reserved_usd, cost_usd) values
  ('mel@x.com', '2026-10-01', 0.5, 0.10), ('mel@x.com', '2026-10-02', 0.5, 0.20),
  ('dan@x.com', '2026-10-03', 0.5, 0.30), ('sam@x.com', '2026-10-04', 0.5, 0.05),
  ('weather-bot', '2026-10-05', 0.5, 0.07), ('dan@x.com', '2026-10-06', 0.5, 0),
  ('dan@x.com', '2026-12-25', 0.5, 9.99);
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step15-claude-charge.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step16-claude-charge-days.sql'), 'utf8'));

const as = async (email) => db.exec(`select set_config('test.email', '${email}', false)`);
const q = async (from, to) => (await db.query(`select public.claude_charge($1, $2, '') as r`, [from, to])).rows[0].r;

await as('dan@x.com');
const r = await q('2026-09-01', '2026-11-01');
const by = Object.fromEntries(r.map(x => [x.player === null ? 'other' : x.player, Number(x.cost)]));
ok(Math.abs(by.p_mel - 0.30) < 1e-9, 'calls by someone linked through their login count to their player (Mel $0.30)');
ok(Math.abs(by.p_dan - 0.30) < 1e-9, 'calls by someone linked when approved count to their player (Dan $0.30)');
ok(Math.abs(by.other - 0.12) < 1e-9, 'calls by unlinked people and the weather bot are grouped as other ($0.12)');
ok(!r.some(x => Number(x.cost) > 9), 'only the chosen period counts');
await as('stranger@x.com');
let refused = false; try { await q('2026-09-01', '2026-11-01'); } catch (e) { refused = /Not on the list/.test(e.message); }
ok(refused, 'people not on the list are refused');
await as('dan@x.com');
let long = false; try { await q('2024-01-01', '2026-11-01'); } catch (e) { long = /up to a year/.test(e.message); }
ok(long, 'periods longer than a year are refused');

// By day (step 16), Sydney dates
await as('dan@x.com');
const d = (await db.query(`select public.claude_charge_days($1, $2, '') as r`, ['2026-09-01', '2026-11-01'])).rows[0].r;
const mel = d.filter(x => x.player === 'p_mel');
ok(mel.length === 2 && mel[0].day === '2026-10-01' && Math.abs(Number(mel[0].cost) - 0.10) < 1e-9, 'by day: each day\'s cost per player, in Sydney dates (Mel 1 Oct $0.10)');
ok(Math.abs(d.reduce((a, x) => a + Number(x.cost), 0) - 0.72) < 1e-9, 'by day adds up to the same total');
await as('stranger@x.com');
let r2 = false; try { await db.query(`select public.claude_charge_days($1, $2, '') as r`, ['2026-09-01', '2026-11-01']); } catch (e) { r2 = /Not on the list/.test(e.message); }
ok(r2, 'by day: people not on the list are refused');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
