// Tests supabase/step30-personal.sql (on top of steps 18, 27 and 28) in an in-memory Postgres (PGlite).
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
await db.exec(fs.readFileSync(path.join(root, 'supabase/step30-personal.sql'), 'utf8'));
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
const P = (who) => 'p_' + U[who][0] + '_';
await db.exec(`insert into public.docs (collection, id, data) values ('${P('ian')}virtual', 'v1', '{"score":72}'), ('${P('carl')}coach', 'c1', '{"text":"hi"}')`);
const list = async (who) => (await q(who, 'select collection, id from public.docs')).map(r => r.collection + '/' + r.id);
let l = await list('ian');
ok(l.includes(P('ian') + 'virtual/v1') && !l.includes(P('carl') + 'coach/c1'), 'a golfer sees their own Personal app data, not anyone else\'s');
ok(l.includes('trips/t1'), '…and still sees Manly Masters as before');
l = await list('carl');
ok(l.includes(P('carl') + 'coach/c1') && !l.includes(P('ian') + 'virtual/v1'), 'the other golfer only sees their own');
ok(!l.includes('trips/t1'), "…and step 30 doesn't open Manly Masters to them");
ok(await can('ian', `insert into public.docs (collection, id, data) values ($1, 'v2', '{}') returning id`, [P('ian') + 'virtual']) !== false, 'a golfer can save to their own Personal app space');
ok(await can('ian', `insert into public.docs (collection, id, data) values ($1, 'x', '{}') returning id`, [P('carl') + 'coach']) === false, "…but not into someone else's");
l = await list('mel');
ok(l.includes(P('ian') + 'virtual/v1') && l.includes(P('carl') + 'coach/c1'), 'owners can see it for support');
console.log(failed ? failed + ' failed' : 'All passed'); process.exit(failed ? 1 : 0);
