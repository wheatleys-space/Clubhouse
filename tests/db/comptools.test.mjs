// Tests supabase/step29-comp-tools.sql (on top of steps 18, 27 and 28) in an in-memory Postgres (PGlite).
// Run: node tests/db/privacy.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const db = new PGlite();
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

const U = {
  mel: ['00000000-0000-0000-0000-000000000001', 'mel@x.com'],   // owner
  ian: ['00000000-0000-0000-0000-000000000002', 'ian@x.com'],   // Manly Masters, linked
  old: ['00000000-0000-0000-0000-000000000003', 'old@x.com'],   // Manly Masters, approved long ago, never linked
  carl: ['00000000-0000-0000-0000-000000000004', 'carl@x.com'], // came in to start his own group, made "bb"
  bea: ['00000000-0000-0000-0000-000000000005', 'bea@x.com'],   // invited to "bb", approved, not joined yet
  zed: ['00000000-0000-0000-0000-000000000006', 'zed@x.com'],   // invited to "zz", nothing to do with bb
};
await db.exec(`
create schema auth;
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create role authenticated; create role anon;
create table auth.users (id uuid primary key, email text);
create schema storage;
create table storage.buckets (id text primary key, name text, public boolean);
create table storage.objects (bucket_id text, name text, primary key (bucket_id, name));
alter table storage.objects enable row level security;
grant usage on schema storage to authenticated; grant select, insert on storage.objects to authenticated;
insert into storage.buckets values ('clubhouse', 'clubhouse', true);
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text, player_id text);
create table public.access_requests (email text primary key, name text not null, note text, status text not null default 'pending', created_at timestamptz default now(), decided_at timestamptz);
create table public.docs (collection text not null, id text not null, data jsonb, updated_at timestamptz default now(), primary key (collection, id));
alter table public.docs enable row level security;
grant select, insert, update, delete on public.docs to authenticated;
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
create function public.is_allowed() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))) $$;
create function public.ch_deny(msg text) returns void language plpgsql as $f$
begin raise exception using errcode = 'P0001', message = 'Clubhouse: ' || msg; end $f$;
insert into public.allowed_users values ('mel@x.com', true, null, null), ('ian@x.com', false, null, null), ('old@x.com', false, null, null),
  ('carl@x.com', false, null, null), ('bea@x.com', false, null, null), ('zed@x.com', false, null, null);
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step18-admin-access.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step27-invites.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step28-comp-privacy.sql'), 'utf8'));
await db.exec(fs.readFileSync(path.join(root, 'supabase/step29-comp-tools.sql'), 'utf8'));
await db.exec(`
insert into public.access_requests (email, name, comp, intent, status) values ('carl@x.com', 'Carl', null, 'new', 'approved'),
  ('bea@x.com', 'Bea', 'bb', 'join', 'approved'), ('zed@x.com', 'Zed', 'zz', 'join', 'approved'), ('old@x.com', 'Old', null, null, 'approved');
insert into public.docs (collection, id, data) values
  ('members', '${U.ian[0]}', '{"playerId":"pian"}'), ('players', 'pian', '{"name":"Ian"}'), ('trips', 't1', '{"name":"MM 2026"}'),
  ('t_trips', 'tt', '{"name":"MM test"}'),
  ('comps', 'main', '{"name":"Manly Masters"}'), ('billing', 'main', '{"plan":"free"}'),
  ('comps', 'bb', '{"name":"Bunker Boys","code":"bb","createdBy":"${U.carl[0]}","members":{"${U.carl[0]}":true}}'),
  ('billing', 'bb', '{"plan":"paid"}'), ('c_bb_players', 'p1', '{"name":"Carl"}'), ('c_bb_t_trips', 'x', '{"name":"BB test"}'),
  ('comps', 'zz', '{"name":"Zeds","code":"zz","createdBy":"someone"}'), ('c_zz_players', 'z1', '{"name":"Zed"}'),
  ('courses', 'k1', '{"name":"Bonville Golf Resort, Blue","par":[4,4,3],"si":[1,2,3],"rating":72.1,"slope":131}'),
  ('c_zz_courses', 'k2', '{"name":"Bonville Golf Resort, Blue","par":[4,4,3],"si":[1,2,3]}'),
  ('c_zz_courses', 'k3', '{"name":"The Lakes","par":[5,4,3],"si":[3,2,1]}'),
  ('c_zz_t_courses', 'k4', '{"name":"Secret Test Course","par":[4],"si":[1]}');
insert into auth.users values ('${U.ian[0]}', 'ian@x.com'), ('${U.carl[0]}', 'carl@x.com'), ('${U.bea[0]}', 'bea@x.com');
`);

async function as(who) { const [uid, email] = U[who]; await db.query(`select set_config('test.uid', $1, false), set_config('test.email', $2, false)`, [uid, email]); }
async function q(who, sql, args) { await as(who); await db.exec('set role authenticated'); try { return (await db.query(sql, args)).rows; } finally { await db.exec('reset role'); } }
async function can(who, sql, args) { try { return await q(who, sql, args); } catch (e) { return false; } }
const colls = async (who) => (await q(who, `select collection || '/' || id k from docs order by 1`)).map(r => r.k);
// Main admin for the Manly Masters tests
await db.exec(`insert into docs values ('config', 'main', '{"roles":{"admin":["pian"]}}')`);

// 1. Invite codes
ok(!(await can('ian', `update docs set data = data || '{"code":"newcode"}' where collection = 'comps' and id = 'bb'`)) || !(await colls('ian')).includes('comps/bb'), "someone outside a comp can't touch it");
ok(!(await can('bea', `select public.comp_join('bb') j`)) === false, 'bea joins bb with its code');
ok(!(await can('bea', `update docs set data = data || '{"code":"mine"}' where collection = 'comps' and id = 'bb'`)), "an ordinary member can't change the code");
ok(!(await can('bea', `update docs set data = jsonb_set(data, '{members}', '{}'::jsonb) where collection = 'comps' and id = 'bb'`)), "…or remove other members");
ok(await can('carl', `update docs set data = data || '{"code":"fresh9"}' where collection = 'comps' and id = 'bb'`), "the comp's creator can reset its code");
ok(!(await can('zed', `select public.comp_join('bb')`)), 'the old code stops working');
let r = await can('zed', `select public.comp_join('fresh9') j`);
ok(r && r[0].j.id === 'bb', 'the new code works');
ok(!(await can('zed', `update docs set data = data || '{"createdBy":"${U.zed[0]}"}' where collection = 'comps' and id = 'bb'`)), "nobody can make themselves a comp's creator");
ok(await can('zed', `update docs set data = data - 'members' || jsonb_build_object('members', (data -> 'members') - '${U.zed[0]}') where collection = 'comps' and id = 'bb'`), 'a member can leave');
ok(!(await can('zed', `delete from docs where collection = 'comps' and id = 'bb'`)) || (await db.query(`select 1 from docs where collection='comps' and id='bb'`)).rows.length === 1, "comps can't be deleted except by an owner");

// 2. Course library
const lib = async (who, s) => (await q(who, `select public.course_library($1) l`, [s]))[0].l;
let L = await lib('carl', 'bonv');
ok(L.length === 1 && L[0].name === 'Bonville Golf Resort, Blue' && L[0].par.length === 3, 'searching finds a course from any comp, once even if several comps have it');
ok((await lib('carl', 'resort bonville')).length === 1, 'words can come in any order');
ok((await lib('carl', 'LAKES')).length === 1 && (await lib('carl', 'xyz')).length === 0, 'any case; no match is empty');
ok((await lib('carl', 'secret')).length === 0, "test-mode courses aren't shared");
ok((await lib('carl', 'b')).length === 0, 'needs at least two letters');

// 3. Photos
ok((await db.query(`select public from storage.buckets where id = 'clubhouse'`)).rows[0].public === false, 'the photo bucket is private');
await db.exec(`insert into storage.objects values ('clubhouse', 'u/2026-01/old.jpg'), ('clubhouse', 'c/main/2026-12/mm.jpg'), ('clubhouse', 'c/bb/2026-12/bb.jpg'), ('clubhouse', 'c/zz/2026-12/zz.jpg')`);
const pics = async (who) => (await q(who, `select name from storage.objects order by 1`)).map(x => x.name);
let P = await pics('ian');
ok(P.includes('c/main/2026-12/mm.jpg') && P.includes('u/2026-01/old.jpg') && !P.includes('c/bb/2026-12/bb.jpg'), 'Manly Masters sees its own photos and older ones, not other comps');
P = await pics('carl');
ok(P.includes('c/bb/2026-12/bb.jpg') && !P.includes('c/main/2026-12/mm.jpg') && !P.includes('c/zz/2026-12/zz.jpg'), "a comp's members see its photos only");
ok((await pics('mel')).length === 4, 'owners see every photo');
ok(await can('carl', `insert into storage.objects values ('clubhouse', 'c/bb/2026-12/new.jpg')`), 'members upload to their own comp');
ok(!(await can('carl', `insert into storage.objects values ('clubhouse', 'c/zz/2026-12/hack.jpg')`)), "…but not into another comp");
ok(!(await can('carl', `insert into storage.objects values ('clubhouse', 'u/2026-12/loose.jpg')`)), 'new photos must be filed under a comp');

// 4. Add to Manly Masters
await as('ian');
let ov = (await db.query(`select public.access_overview() o`)).rows[0].o;
const row = e => ov.approved.find(a => a.email === e);
ok(row('carl@x.com').outside && row('carl@x.com').from === 'their own group' && row('bea@x.com').outside && row('bea@x.com').from === 'Bunker Boys', 'the Manly Masters list shows who came from elsewhere, and where');
ok(!row('ian@x.com').outside && !row('old@x.com').outside, '…and not the Manly Masters regulars');
ok(!(await can('carl', `select public.access_main('bea@x.com', true)`)), "only Manly Masters admins can add people to it");
await as('ian'); await db.query(`select public.access_main('bea@x.com', true)`);
ok((await colls('bea')).includes('trips/t1'), 'once added, they see Manly Masters');
await as('ian'); ov = (await db.query(`select public.access_overview() o`)).rows[0].o;
ok(!ov.approved.find(a => a.email === 'bea@x.com').outside, '…and drop off the "not in Manly Masters" list');

console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
