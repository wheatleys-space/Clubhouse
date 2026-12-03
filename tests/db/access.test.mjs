// Tests supabase/step18-admin-access.sql in an in-memory Postgres (PGlite).
// Run: node tests/db/access.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const db = new PGlite();
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

const OWNER = '00000000-0000-0000-0000-000000000001', ADMIN = '00000000-0000-0000-0000-000000000002', GOLFER = '00000000-0000-0000-0000-000000000003';
await db.exec(`
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create role authenticated; create role anon;
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text, player_id text);
create table public.access_requests (email text primary key, name text not null, note text, status text not null default 'pending', created_at timestamptz default now(), decided_at timestamptz);
create table public.docs (collection text not null, id text not null, data jsonb, primary key (collection, id));
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
insert into public.allowed_users values ('mel@x.com', true, null, null), ('ian@x.com', false, null, 'pian'), ('rob@x.com', false, null, 'prob');
insert into public.docs values ('config', 'main', '{"roles":{"admin":["pian"]}}'),
  ('members', '${ADMIN}', '{"playerId":"pian"}'), ('members', '${GOLFER}', '{"playerId":"prob"}');
insert into public.access_requests (email, name) values ('new@x.com', 'New Golfer'), ('two@x.com', 'Second');
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step18-admin-access.sql'), 'utf8'));

const as = async (uid, email) => { await db.exec(`select set_config('test.uid', '${uid}', false), set_config('test.email', '${email}', false)`); };
const tryRun = async (sql) => { try { await db.query(sql); return true; } catch (e) { return false; } };

await as(GOLFER, 'rob@x.com');
ok(!(await tryRun(`select public.access_overview()`)), 'a golfer without the Admin role cannot see join requests');
ok(!(await tryRun(`select public.access_decide('new@x.com', true, null)`)), 'a golfer cannot approve anyone');

await as(ADMIN, 'ian@x.com');
const ov = (await db.query(`select public.access_overview() as o`)).rows[0].o;
ok(ov.pending.length === 2, 'the comp admin sees the 2 join requests');
ok(await tryRun(`select public.access_decide('new@x.com', true, 'pnew')`), 'the comp admin can approve someone');
ok((await db.query(`select player_id from public.allowed_users where email = 'new@x.com'`)).rows[0]?.player_id === 'pnew', 'approved, and linked to their player');
ok(await tryRun(`select public.access_decide('two@x.com', false, null)`), 'the comp admin can decline someone');
ok(await tryRun(`select public.access_add('three@x.com', 'Third', null)`), 'the comp admin can add someone directly');
await db.query(`select public.access_remove('mel@x.com')`);
ok((await db.query(`select count(*)::int n from public.allowed_users where email = 'mel@x.com'`)).rows[0].n === 1, 'an admin can never remove an owner');

await db.exec(`update public.docs set data = '{"roles":{"admin":[]}}' where collection = 'config'`);
ok(!(await tryRun(`select public.access_overview()`)), "with nobody holding Admin, it isn't open to everyone");

await as(OWNER, 'mel@x.com');
ok(await tryRun(`select public.access_overview()`), 'the owner can still do everything');

console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
