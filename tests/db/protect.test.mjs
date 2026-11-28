// Tests supabase/step13-protect.sql in an in-memory Postgres (PGlite).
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
ok(true, 'server jobs (no login) can write anything');

// ---- account links
await as('bob');
ok(await allowed(() => put('members', U.bob[0], { playerId: 'p_bob' })), 'Bob can link his own login to a free player');
ok(!(await allowed(() => put('members', U.kev[0], { playerId: 'p_bob' }))), "Bob can't write someone else's login link");
ok(!(await allowed(() => put('members', U.bob[0], { playerId: 'p_kev' }))), "Bob can't take a player someone else holds (so he can't become them)");
ok(!(await allowed(() => del('members', U.kev[0]))), "Bob can't release Kev's player");
await as('sam');
ok(await allowed(() => del('members', 'old-artifact-login')), "Sam can clear an old login's link to the player the owner chose for him");
ok(await allowed(() => put('members', U.sam[0], { playerId: 'p_sam' })), 'Sam can link to the player the owner chose for him');
await as('dave');
ok(await allowed(() => del('members', U.kev[0])), 'an admin can release a player');
await as('server'); await put('members', U.kev[0], { playerId: 'p_kev' });

// ---- chat
await as('bob');
ok(await allowed(() => put('messages', 'm_bob', { pid: 'p_bob', text: 'hi', ts: 2, reactions: {} })), 'Bob can post as himself');
ok(!(await allowed(() => put('messages', 'm_fake', { pid: 'p_kev', text: 'I am Kev', ts: 3, reactions: {} }))), "Bob can't post as Kev");
ok(await allowed(() => put('messages', 'm_roast', { pid: 'claude', bot: true, text: 'roast', ts: 4, reactions: {} })), 'any phone can post a roast as the bot');
ok(await allowed(() => put('messages', 'm_kev', { pid: 'p_kev', text: 'Breaking 90 this time', ts: 1, reactions: { '😂': ['p_bob'] } })), "Bob can react to Kev's message");
ok(!(await allowed(() => put('messages', 'm_kev', { pid: 'p_kev', text: 'I am a hacker', ts: 1, reactions: {} }))), "Bob can't change the words of Kev's message");
ok(!(await allowed(() => del('messages', 'm_kev'))), "Bob can't delete Kev's message");
ok(await allowed(() => del('messages', 'm_bob')), 'Bob can delete his own message');
await as('dave');
ok(await allowed(() => del('messages', 'm_kev')), "an admin can delete anyone's message");

// ---- roles and settings
await as('bob');
ok(!(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roastOff: true, currentTripId: 't1' }))), "Bob can't change admin settings (roast bot switch)");
ok(!(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave', 'p_bob'], poker: ['p_bob'] }, roastOff: false, currentTripId: 't1' }))), "Bob can't make himself an admin");
ok(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roastOff: false, currentTripId: 't2' })), 'anyone can switch the current trip, as the trip manager does');
ok(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roleTemp: { poker: { to: 'p_kev', from: 'p_bob', until: 9 } }, roastOff: false, currentTripId: 't2' })), 'the poker manager can hand poker to Kev for 4 hours');
await as('kev');
ok(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roleTemp: {}, roastOff: false, currentTripId: 't2' })), 'whoever is covering can hand the role back');
await as('bob');
ok(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_kev'] }, roleResign: { poker: { pid: 'p_bob', to: 'p_kev' } }, roleTemp: {}, roastOff: false, currentTripId: 't2' })), 'the poker manager can hand poker over for good');
ok(!(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roleResign: { poker: { pid: 'p_bob', to: 'p_kev' } }, roleTemp: {}, roastOff: false, currentTripId: 't2' }))), "once he's handed it over, Bob can't take poker back");
await as('dave');
ok(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'], poker: ['p_bob'] }, roastOff: true, currentTripId: 't2' })), 'an admin can change roles and settings');
await as('owner');
ok(await allowed(() => put('config', 'main', { roles: { admin: ['p_dave'] }, roastOff: false })), 'the owner is never blocked');

// ---- other comps
await as('server'); await put('comps', 'abc', { name: 'Bob\'s comp', createdBy: U.bob[0] });
await as('bob');
ok(await allowed(() => put('c_abc_config', 'main', { roles: { admin: ['p_x'] }, roastOff: true })), 'the person who created a comp is its admin');
await as('kev');
ok(await allowed(() => put('c_new_config', 'main', { roastOff: true })), 'in a comp with no admin yet, settings are open, as in the app');

// ---- other data isn't blocked, but it's logged
await as('kev');
ok(await allowed(() => put('scores', 't1_r1_p_bob', { pid: 'p_bob', gross: [4, 5, 3] })), "scores aren't blocked (any group member enters any hole)");
ok(await allowed(() => put('t_scores', 't1_r1_p_bob', { pid: 'p_bob', gross: [9] })), 'test mode writes work');
await as('owner');
const log = (await db.query(`select change_log_recent(50) as j`)).rows[0].j;
const sc = log.find(x => x.collection === 'scores');
ok(sc && sc.who === 'kev@x.com' && sc.action === 'added', 'the change log records who changed a score');
ok(!log.some(x => x.collection === 't_scores' || x.collection === 'messages'), "test mode and chat aren't logged");
const bobCfg = log.filter(x => x.collection === 'config' && x.action === 'changed' && x.who === 'bob@x.com');
ok(bobCfg.some(x => x.fields.includes('currentTripId')) && bobCfg.some(x => x.fields.includes('roleResign')), 'the change log lists which fields changed');
await as('kev');
ok(!(await allowed(async () => { try { await db.query(`select change_log_recent(5)`); } catch (e) { throw new Error('Clubhouse: ' + e.message); } })), 'only the owner can read the change log');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
