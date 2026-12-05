// Tests supabase/step26-billing.sql (on top of steps 13, 22 and 24) in an in-memory Postgres (PGlite).
// Run: npm i @electric-sql/pglite@0.2.17 (anywhere on the module path), then
//      node tests/db/protect.test.mjs   (from the repo root)
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const db = new PGlite();
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

// Stand-ins for Supabase's auth and cron schemas.
await db.exec(`
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create schema cron;
create table cron.job (jobname text);
create function cron.schedule(a text, b text, c text) returns int language sql as $$ insert into cron.job values (a); select 1 $$;
create function cron.unschedule(a text) returns boolean language sql as $$ delete from cron.job where jobname = a; select true $$;
create role authenticated; create role anon; create role service_role;

-- The parts of schema.sql these rules rely on.
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text, player_id text, added_at timestamptz default now());
create table public.access_requests (email text primary key, name text not null, note text, status text not null default 'pending', created_at timestamptz default now(), decided_at timestamptz);
create table public.docs (collection text not null, id text not null, data jsonb not null default '{}', updated_at timestamptz not null default now(), primary key (collection, id));
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step13-protect.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step22-link-approval.sql'), 'utf8'));
await db.exec(`create schema if not exists net; create table if not exists net.calls (body jsonb);
create or replace function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into net.calls values (body); select 1::bigint $$;`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step24-restore.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step26-billing.sql'), 'utf8'));

const U = {
  owner: ['00000000-0000-0000-0000-000000000001', 'owner@x.com'],
  dave: ['00000000-0000-0000-0000-000000000002', 'dave@x.com'],   // admin role, player p_dave
  bob: ['00000000-0000-0000-0000-000000000003', 'bob@x.com'],     // poker manager, player p_bob
  kev: ['00000000-0000-0000-0000-000000000004', 'kev@x.com'],     // ordinary member, player p_kev
  sam: ['00000000-0000-0000-0000-000000000005', 'sam@x.com'],     // newly approved, owner chose p_sam
  server: ['', ''],
};
async function as(who) { const [uid, email] = U[who]; await db.query(`select set_config('test.uid', $1, false), set_config('test.email', $2, false)`, [uid, email]); }
async function put(coll, id, data) { await db.query(`insert into docs (collection, id, data) values ($1, $2, $3) on conflict (collection, id) do update set data = excluded.data`, [coll, id, JSON.stringify(data)]); }
async function del(coll, id) { await db.query(`delete from docs where collection = $1 and id = $2`, [coll, id]); }
async function allowed(fn) { try { await fn(); return true; } catch (e) { return /Clubhouse:/.test(e.message) ? false : (() => { throw e; })(); } }
async function get(coll, id) { const r = await db.query(`select data from docs where collection = $1 and id = $2`, [coll, id]); return r.rows[0] && r.rows[0].data; }

await as('server');
await db.exec(`insert into allowed_users (email, is_owner, player_id) values ('owner@x.com', true, null), ('dave@x.com', false, null), ('kev@x.com', false, null)`);
await put('members', U.dave[0], { playerId: 'p_dave' });
await put('members', U.kev[0], { playerId: 'p_kev' });
await put('config', 'main', { roles: { admin: ['p_dave'] } });
ok(await allowed(() => put('billing', 'abc', { plan: 'paid', pp: 5 })), 'a server job can write billing');

await as('owner');
ok(await allowed(() => put('billing', 'abc', { plan: 'paid', pp: 5, passes: { t1: { amount: 60 } } })), 'an owner can set a plan and mark a pass paid');
await as('dave');
ok(!(await allowed(() => put('billing', 'abc', { plan: 'free' }))), "a comp admin can't change their plan");
ok(!(await allowed(() => put('billing', 'main', { plan: 'free' }))), "a comp admin can't add a plan");
ok(!(await allowed(() => del('billing', 'abc'))), "a comp admin can't delete a plan");
await as('kev');
ok(!(await allowed(() => put('billing', 'abc', { plan: 'paid', passes: { t9: { amount: 1 } } }))), "a member can't mark a pass paid");
ok(await allowed(() => put('messages', 'm1', { pid: 'p_kev', text: 'hi', ts: 1, reactions: {} })), 'everything else still works as before');
ok((await get('billing', 'abc')).passes.t1.amount === 60, 'the plan is unchanged');

const r = await db.query(`select public.restore_in_scope('billing', '') a, public.restore_in_scope('billing', 'all') b, public.restore_in_scope('comps', '') c, public.restore_in_scope('players', '') d`);
ok(r.rows[0].a === false && r.rows[0].b === true && r.rows[0].c === false && r.rows[0].d === true, 'restoring one comp leaves plans alone; restoring everything includes them');

console.log(failed ? failed + ' failed' : 'All passed'); process.exit(failed ? 1 : 0);
