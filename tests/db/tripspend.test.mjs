// Tests supabase/step20-spend-alerts-by-trip.sql in an in-memory Postgres (PGlite).
// Run: node tests/db/tripspend.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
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
create role authenticated; create role anon; create role service_role;
create table public.hooks (body jsonb);
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds integer) returns bigint
  language sql as $$ insert into public.hooks values (body) returning 1::bigint $$;
create table public.allowed_users (email text primary key, is_owner boolean not null default false);
create table public.app_settings (key text primary key, value text, updated_at timestamptz);
create table public.docs (collection text not null, id text not null, data jsonb, primary key (collection, id));
create table public.claude_calls (id bigint generated always as identity primary key, email text not null, at timestamptz not null default now(), reserved_usd numeric(10,4) not null, cost_usd numeric(10,4), input_tokens integer, output_tokens integer);
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
insert into public.allowed_users values ('mel@x.com', true), ('ian@x.com', false);
insert into public.app_settings values ('claude_alert_step_usd', '100', now());
insert into public.docs values ('trips', 'tc', '{"name":"Canberra Mar 2027"}');
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step20-spend-alerts-by-trip.sql'), 'utf8'));

const as = async (email) => { await db.exec(`select set_config('test.email', '${email}', false)`); };
const tryRun = async (sql) => { try { await db.query(sql); return true; } catch (e) { return false; } };
const call = async (cost, trip = 'tc', comp = '') => {
  const id = (await db.query(`insert into public.claude_calls (email, reserved_usd, comp, trip) values ('ian@x.com', 1, $1, $2) returning id`, [comp, trip])).rows[0].id;
  await db.query(`update public.claude_calls set cost_usd = $1 where id = $2`, [cost, id]);
};
const hooks = async () => (await db.query(`select body from public.hooks`)).rows.map((r) => r.body);

await as('ian@x.com');
ok(!(await tryRun(`select public.owner_spend()`)), 'a golfer cannot see the spending settings');
ok(!(await tryRun(`select public.owner_spend_settings(1, 1, 1, 1)`)), 'a golfer cannot change them');

await as('mel@x.com');
let o = (await db.query(`select public.owner_spend() as o`)).rows[0].o;
ok(o.trip_step == 5 && o.low == 5 && o.balance === null && o.balance_est === null, 'defaults: trip alert every US$5, low balance US$5, no balance yet');

await call(3); await call(1.5);
ok((await hooks()).length === 0, 'no alert before the trip passes US$5');
await call(1);
let h = await hooks();
ok(h.length === 1 && h[0].kind === 'trip_spend' && h[0].trip === 'tc' && h[0].comp === '', 'the comp admin is alerted when the trip passes US$5');
await call(2, 'other', 'c_abc_');
ok((await hooks()).length === 1, "another comp's trip has its own total");

await db.query(`select public.owner_spend_settings(null, 0, 2, 10)`);
o = (await db.query(`select public.owner_spend() as o`)).rows[0].o;
ok(o.trip_step == 0 && o.low == 2 && Number(o.balance) === 10 && Number(o.balance_est) === 10 && o.month_step == 100, 'the owner saves the settings (null keeps the monthly step)');
await call(7);
ok(Number((await db.query(`select public.owner_spend() as o`)).rows[0].o.balance_est) === 3, 'the balance estimate drops with each use');
ok((await hooks()).length === 1, 'trip alerts off at 0');
await call(1.5);
h = await hooks();
ok(h.length === 2 && h[1].kind === 'low_balance', 'owners are alerted once the balance estimate drops below US$2');
await call(0.5);
ok((await hooks()).length === 2, '...and only as it crosses, not on every use after');
o = (await db.query(`select public.owner_spend() as o`)).rows[0].o;
const tc = o.trips.find((t) => t.trip === 'tc');
ok(tc && tc.name === 'Canberra Mar 2027' && Number(tc.cost) === 14.5 && tc.calls === 6, 'spending by trip, with the trip name');
ok(!(await tryRun(`select public.owner_spend_settings(-1, null, null, null)`)), 'a negative amount is refused');

console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
