// Tests supabase/step17-spend-alerts.sql in an in-memory Postgres (PGlite).
// Run: node tests/db/spend.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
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
create schema auth; create schema net;
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create role authenticated; create role anon;
create table net.calls (body jsonb);
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into net.calls values (body); select 1::bigint $$;
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text);
create table public.access_requests (email text primary key, name text);
create table public.usage (month text primary key, calls int, cost_usd numeric);
create table public.app_settings (key text primary key, value text, updated_at timestamptz);
create table public.claude_calls (id bigint generated always as identity primary key, email text not null, at timestamptz not null default now(), reserved_usd numeric(10,4) not null, cost_usd numeric(10,4));
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
insert into public.allowed_users values ('mel@x.com', true, null), ('dan@x.com', false, null);
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step17-spend-alerts.sql'), 'utf8'));

const calls = async () => (await db.query('select count(*)::int as n from net.calls')).rows[0].n;
const spend = async (cost) => { const r = await db.query(`insert into public.claude_calls (email, reserved_usd) values ('dan@x.com', 1) returning id`); await db.query('update public.claude_calls set cost_usd = $1 where id = $2', [cost, r.rows[0].id]); };

ok((await db.query(`select value from public.app_settings where key = 'claude_alert_step_usd'`)).rows[0].value === '5', 'the alert starts at every US$5');
await spend(2.0); await spend(2.5);
ok(await calls() === 0, 'no alert while the month is under US$5 ($4.50)');
await spend(1.0);
ok(await calls() === 1, 'an alert when it passes US$5 ($5.50)');
await spend(3.0);
ok(await calls() === 1, 'no second alert until the next step ($8.50)');
await spend(2.0);
ok(await calls() === 2, 'another alert at US$10 ($10.50)');

await db.exec(`select set_config('test.email', 'dan@x.com', false)`);
let refused = false; try { await db.query('select public.usage_set_alert(10)'); } catch (e) { refused = /Only the app owner/.test(e.message); }
ok(refused, 'only the owner can change the step');
await db.exec(`select set_config('test.email', 'mel@x.com', false)`);
await db.query('select public.usage_set_alert(20)');
ok((await db.query('select public.usage_overview() as o')).rows[0].o.alert_step == 20, 'the owner can change it, and the spending screen shows it');
await spend(5.0);
ok(await calls() === 2, 'with US$20 steps, $15.50 brings no alert');
await spend(5.0);
ok(await calls() === 3, 'and passing US$20 does');
await db.query('select public.usage_set_alert(0)');
await spend(30.0);
ok(await calls() === 3, '0 turns the alerts off');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
