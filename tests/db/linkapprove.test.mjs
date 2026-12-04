// Tests supabase/step22-link-approval.sql (on top of step 13) in an in-memory Postgres (PGlite).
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

// Setup as the server (no login): people, links, roles, a chat message, an old login's link.
await as('server');
await db.exec(`insert into allowed_users (email, is_owner, player_id) values ('owner@x.com', true, null), ('dave@x.com', false, null), ('bob@x.com', false, null), ('kev@x.com', false, null), ('sam@x.com', false, 'p_sam')`);
await put('members', U.dave[0], { playerId: 'p_dave' });
await put('members', U.kev[0], { playerId: 'p_kev' });
await put('members', 'old-artifact-login', { playerId: 'p_sam' });
await put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roastOff: false, currentTripId: 't1' });
await put('messages', 'm_kev', { pid: 'p_kev', text: 'Breaking 90 this time', ts: 1, reactions: {} });

await as('bob');
ok(!(await allowed(() => put('members', U.bob[0], { playerId: 'p_bob' }))), "Bob can't link himself to a player without an admin");
ok(await allowed(() => put('members', U.bob[0], { want: 'p_bob', wantTs: 1, email: 'bob@x.com' })), 'Bob can ask to be linked to a player');
ok(!(await allowed(() => put('members', U.kev[0], { want: 'p_kev' }))), "Bob can't ask on someone else's behalf");

await as('dave');
ok(await allowed(() => put('members', U.bob[0], { playerId: 'p_bob', ts: 2, by: 'admin' })), 'an admin can approve Bob as p_bob');

await as('bob');
ok(await allowed(() => put('members', U.bob[0], { playerId: 'p_bob', ts: 3, note: 'same player' })), 'Bob can save his link again with the same player');
ok(!(await allowed(() => put('members', U.bob[0], { playerId: 'p_new' }))), "Bob can't switch himself to another player");
ok(await allowed(() => put('members', U.bob[0], { playerId: 'p_bob', want: 'p_new', wantTs: 4 })), 'Bob can ask to switch, keeping his player meanwhile');
ok(await allowed(() => del('members', U.bob[0])), 'Bob can unlink himself');

await as('sam');
ok(await allowed(() => put('members', U.sam[0], { playerId: 'p_sam' })), 'Sam can link to the player the owner chose for him, no admin needed');
ok(!(await allowed(() => put('members', U.sam[0], { playerId: 'p_other' }))), "Sam can't link to a different player");

await as('kev');
ok(await allowed(() => put('c_new_members', U.kev[0], { playerId: 'p_kev' })), 'in a comp with no admin yet, people can still link themselves');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
