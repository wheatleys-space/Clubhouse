// Tests supabase/step27-invites.sql (on top of step 18) in an in-memory Postgres (PGlite).
// Run: node tests/db/invites.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const db = new PGlite();
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

const OWNER = '00000000-0000-0000-0000-000000000001', IAN = '00000000-0000-0000-0000-000000000002', ROB = '00000000-0000-0000-0000-000000000003',
  CARL = '00000000-0000-0000-0000-000000000004', TESS = '00000000-0000-0000-0000-000000000005';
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
alter table public.docs enable row level security;
grant select, insert, update, delete on public.docs to authenticated;
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
create function public.is_allowed() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))) $$;
create function public.ch_deny(msg text) returns void language plpgsql as $f$
begin raise exception using errcode = 'P0001', message = 'Clubhouse: ' || msg; end $f$;
insert into public.allowed_users values ('mel@x.com', true, null, null), ('ian@x.com', false, null, 'pian'), ('rob@x.com', false, null, 'prob'),
  ('carl@x.com', false, null, null), ('tess@x.com', false, null, null);
-- Ian is Manly Masters' admin. Carl created the "abc123" comp. Tess holds Admin in it. Rob is an ordinary golfer.
insert into public.docs values ('config', 'main', '{"roles":{"admin":["pian"]}}'),
  ('members', '${IAN}', '{"playerId":"pian"}'), ('members', '${ROB}', '{"playerId":"prob"}'),
  ('comps', 'abc123', '{"name":"Bunker Boys","createdBy":"${CARL}"}'),
  ('c_abc123_config', 'main', '{"roles":{"admin":["ptess"]}}'), ('c_abc123_members', '${TESS}', '{"playerId":"ptess"}'),
  ('comps', 'nobody', '{"name":"Orphans","createdBy":"someone-gone"}');
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step18-admin-access.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step27-invites.sql'), 'utf8'));
await db.exec(`insert into public.access_requests (email, name, comp) values ('mm@x.com', 'MM Golfer', 'main'), ('old@x.com', 'Untagged', null),
  ('bb@x.com', 'BB Golfer', 'abc123'), ('bb2@x.com', 'BB Second', 'abc123'), ('or@x.com', 'Orphan', 'nobody')`);

const as = async (uid, email) => { await db.exec(`select set_config('test.uid', '${uid}', false), set_config('test.email', '${email}', false)`); };
const tryRun = async (sql) => { try { await db.query(sql); return true; } catch (e) { return false; } };
const emails = (o) => o.pending.map(p => p.email).sort().join(',');

await as(IAN, 'ian@x.com');
let ov = (await db.query(`select public.access_overview() as o`)).rows[0].o;
ok(emails(ov) === 'mm@x.com,old@x.com', 'Manly Masters admin sees only Manly Masters and untagged requests');
ok(!(await tryRun(`select public.access_decide('bb@x.com', true, null)`)), 'Manly Masters admin cannot approve a request for another comp');
ok(!(await tryRun(`select public.comp_access_overview('abc123')`)), "Manly Masters admin cannot see another comp's requests");
ok(await tryRun(`select public.comp_access_decide('main', 'mm@x.com', true)`), 'comp_access_decide for main works for its admin');

await as(CARL, 'carl@x.com');
ov = (await db.query(`select public.comp_access_overview('abc123') as o`)).rows[0].o;
ok(emails(ov) === 'bb2@x.com,bb@x.com', "the comp's creator sees its 2 requests");
ok(await tryRun(`select public.comp_access_decide('abc123', 'bb@x.com', true)`), "the comp's creator can approve");
ok((await db.query(`select count(*)::int n from public.allowed_users where email = 'bb@x.com'`)).rows[0].n === 1, 'approved people can sign in');
ok(!(await tryRun(`select public.comp_access_decide('abc123', 'mm@x.com', true)`)), "can't approve someone asking for a different comp");
ok(!(await tryRun(`select public.access_overview()`)), 'a comp creator is not a Manly Masters admin');

await as(TESS, 'tess@x.com');
ok(await tryRun(`select public.comp_access_decide('abc123', 'bb2@x.com', false)`), "the comp's Admin can decline");
ov = (await db.query(`select public.comp_access_overview('abc123') as o`)).rows[0].o;
ok(ov.pending.length === 0 && ov.approved.length === 1 && ov.approved[0].email === 'bb@x.com', 'their list shows who they let in');

await as(ROB, 'rob@x.com');
ok(!(await tryRun(`select public.comp_access_overview('abc123')`)), 'an ordinary golfer cannot see requests');
ok(!(await tryRun(`select public.comp_access_decide('nobody', 'or@x.com', true)`)), 'a comp with no admin is not open to everyone');

await as(OWNER, 'mel@x.com');
ov = (await db.query(`select public.access_overview() as o`)).rows[0].o;
ok(emails(ov) === 'old@x.com,or@x.com', 'the owner sees every waiting request');
ok(await tryRun(`select public.comp_access_decide('nobody', 'or@x.com', true)`), 'the owner can approve for any comp');

// Feedback
const asUser = async (uid, email, sql) => { await as(uid, email); await db.exec('set role authenticated'); try { return await db.query(sql); } finally { await db.exec('reset role'); } };
const tryUser = async (uid, email, sql) => { try { await asUser(uid, email, sql); return true; } catch (e) { return false; } };
await db.exec(`create policy docs_insert on public.docs for insert to authenticated with check (public.is_allowed());
create policy docs_update on public.docs for update to authenticated using (public.is_allowed()) with check (public.is_allowed());
create policy docs_delete on public.docs for delete to authenticated using (public.is_allowed());`);
ok(await tryUser(ROB, 'rob@x.com', `insert into docs values ('feedback', '${ROB}_t1', '{"stars":4}')`), 'a golfer can leave feedback');
ok(!(await tryUser(ROB, 'rob@x.com', `insert into docs values ('feedback', '${IAN}_t1', '{"stars":1}')`)), "a golfer can't leave feedback as someone else");
ok(await tryUser(ROB, 'rob@x.com', `update docs set data = '{"stars":5}' where collection = 'feedback' and id = '${ROB}_t1'`), 'a golfer can change their own feedback');
ok(await tryUser(IAN, 'ian@x.com', `insert into docs values ('feedback', '${IAN}_t1', '{"stars":3}')`), 'another golfer leaves feedback');
let r = await asUser(ROB, 'rob@x.com', `select id from docs where collection = 'feedback'`);
ok(r.rows.length === 1 && r.rows[0].id === `${ROB}_t1`, "golfers only see their own feedback");
r = await asUser(ROB, 'rob@x.com', `select id from docs where collection = 'config'`);
ok(r.rows.length >= 1, 'everything else still reads as before');
await asUser(ROB, 'rob@x.com', `delete from docs where collection = 'feedback' and id = '${ROB}_t1'`).catch(() => {});
ok((await db.query(`select count(*)::int n from docs where collection = 'feedback' and id = '${ROB}_t1'`)).rows[0].n === 1, "golfers can't delete feedback");
r = await asUser(OWNER, 'mel@x.com', `select id from docs where collection = 'feedback'`);
ok(r.rows.length === 2, 'the owner reads all feedback');

console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
