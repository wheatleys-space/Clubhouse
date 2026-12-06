// Tests supabase/step28-comp-privacy.sql (on top of steps 18 and 27) in an in-memory Postgres (PGlite).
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
await db.exec(`
insert into public.access_requests (email, name, comp, intent, status) values ('carl@x.com', 'Carl', null, 'new', 'approved'),
  ('bea@x.com', 'Bea', 'bb', 'join', 'approved'), ('zed@x.com', 'Zed', 'zz', 'join', 'approved'), ('old@x.com', 'Old', null, null, 'approved');
insert into public.docs (collection, id, data) values
  ('members', '${U.ian[0]}', '{"playerId":"pian"}'), ('players', 'pian', '{"name":"Ian"}'), ('trips', 't1', '{"name":"MM 2026"}'),
  ('t_trips', 'tt', '{"name":"MM test"}'),
  ('comps', 'main', '{"name":"Manly Masters"}'), ('billing', 'main', '{"plan":"free"}'),
  ('comps', 'bb', '{"name":"Bunker Boys","code":"bb","createdBy":"${U.carl[0]}","members":{"${U.carl[0]}":true}}'),
  ('billing', 'bb', '{"plan":"paid"}'), ('c_bb_players', 'p1', '{"name":"Carl"}'), ('c_bb_t_trips', 'x', '{"name":"BB test"}'),
  ('comps', 'zz', '{"name":"Zeds","code":"zz","createdBy":"someone"}'), ('c_zz_players', 'z1', '{"name":"Zed"}');
`);

async function as(who) { const [uid, email] = U[who]; await db.query(`select set_config('test.uid', $1, false), set_config('test.email', $2, false)`, [uid, email]); }
async function q(who, sql, args) { await as(who); await db.exec('set role authenticated'); try { return (await db.query(sql, args)).rows; } finally { await db.exec('reset role'); } }
async function can(who, sql, args) { try { const r = await q(who, sql, args); return r; } catch (e) { return false; } }
const colls = async (who) => (await q(who, `select collection || '/' || id k from docs order by 1`)).map(r => r.k);
const has = (list, k) => list.includes(k);

let l = await colls('ian');
ok(has(l, 'trips/t1') && has(l, 'players/pian') && has(l, 't_trips/tt') && has(l, 'comps/main') && has(l, 'billing/main'), 'a linked Manly Masters golfer still sees Manly Masters, test mode included');
ok(!has(l, 'c_bb_players/p1') && !has(l, 'comps/bb') && !has(l, 'billing/bb'), "…but not another comp's data, its code or its plan");

l = await colls('old');
ok(has(l, 'trips/t1'), 'someone approved for Manly Masters long ago (never linked) still gets in');

l = await colls('carl');
ok(!has(l, 'trips/t1') && !has(l, 'comps/main'), 'someone who came in to start their own group does not see Manly Masters');
ok(has(l, 'c_bb_players/p1') && has(l, 'comps/bb') && has(l, 'billing/bb') && has(l, 'c_bb_t_trips/x'), '…but sees the comp they made');

l = await colls('bea');
ok(has(l, 'comps/bb') && has(l, 'c_bb_players/p1') && !has(l, 'trips/t1'), "invited and approved for a comp: sees it straight away, not Manly Masters");
ok(!has(l, 'comps/zz') && !has(l, 'c_zz_players/z1'), '…and nothing of other comps');

l = await colls('mel');
ok(has(l, 'c_zz_players/z1') && has(l, 'c_bb_players/p1') && has(l, 'trips/t1'), 'the owner sees everything');

// Writing
ok(!(await can('zed', `insert into docs values ('c_bb_players', 'hack', '{}')`)), "can't write into a comp you're not in");
ok(!(await can('carl', `insert into docs values ('trips', 'hack', '{}')`)), "can't write into Manly Masters if you can't see it");
ok(await can('carl', `insert into docs values ('c_bb_scores', 's1', '{}')`), 'members write to their own comp');
ok(await can('zed', `insert into docs (collection, id, data) values ('comps', 'nw', '{"name":"New","createdBy":"${U.zed[0]}"}')`), 'anyone can start a new comp');
ok((await colls('zed')).includes('comps/nw'), '…and it shows up for them');
ok(!(await can('zed', `insert into docs (collection, id, data) values ('comps', 'bb', '{"name":"Mine now","createdBy":"${U.zed[0]}"}') on conflict (collection, id) do update set data = excluded.data`)), "can't take over someone else's comp by re-creating it");

// Joining with a code
let r = await can('zed', `select public.comp_join('bb') j`);
ok(r && r[0].j.id === 'bb', 'joining with a code works');
ok((await colls('zed')).includes('c_bb_players/p1'), '…and opens up that comp');
ok(!(await can('carl', `select public.comp_join('main')`)), "Manly Masters can't be joined with a code");
ok(!(await can('carl', `select public.comp_join('nope')`)), 'a wrong code is refused');

// What the app is told
const me = async (who) => (await q(who, `select public.clubhouse_me() m`))[0].m;
ok((await me('carl')).main === false && (await me('ian')).main === true, 'the app is told who can see Manly Masters');
ok((await me('bea')).invited === 'bb', '…and which comp an invite was for');

console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
