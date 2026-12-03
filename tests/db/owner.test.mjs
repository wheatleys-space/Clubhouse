// Tests supabase/step19-owner-overview.sql in an in-memory Postgres (PGlite).
// Run: node tests/db/owner.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { PGlite } = require('@electric-sql/pglite');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
const db = new PGlite();
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };

const MEL = '00000000-0000-0000-0000-000000000001', IAN = '00000000-0000-0000-0000-000000000002', ROB = '00000000-0000-0000-0000-000000000003';
await db.exec(`
create schema auth;
create table auth.users (id uuid primary key, email text, last_sign_in_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create role authenticated; create role anon;
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text, added_at timestamptz not null default now(), player_id text);
create table public.access_requests (email text primary key, name text not null, note text, status text not null default 'pending', created_at timestamptz default now(), decided_at timestamptz);
create table public.docs (collection text not null, id text not null, data jsonb, primary key (collection, id));
create table public.claude_calls (id bigint generated always as identity primary key, email text not null, at timestamptz not null default now(), reserved_usd numeric(10,4) not null, cost_usd numeric(10,4), input_tokens integer, output_tokens integer);
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
insert into auth.users values ('${MEL}', 'mel@x.com', now()), ('${IAN}', 'Ian@x.com', null), ('${ROB}', 'rob@x.com', null);
insert into public.allowed_users (email, is_owner) values ('mel@x.com', true), ('ian@x.com', false), ('rob@x.com', false), ('new@x.com', false);
insert into public.access_requests (email, name) values ('new@x.com', 'New Golfer');
insert into public.docs values
  ('members', '${MEL}', '{"playerId":"pmel"}'), ('players', 'pmel', '{"name":"Mel W"}'),
  ('c_abc123_members', '${MEL}', '{"playerId":"pm2"}'),
  ('members', '${IAN}', '{"playerId":"pian"}'), ('players', 'pian', '{"name":"Ian B"}'),
  ('t_members', '${ROB}', '{"playerId":"ptest"}'),
  ('c_abc123_members', '${ROB}', '{"playerId":"prob"}'), ('c_abc123_players', 'prob', '{"name":"Rob C"}');
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step19-owner-overview.sql'), 'utf8'));
await db.exec(`
insert into public.claude_calls (email, at, reserved_usd, cost_usd) values
  ('ian@x.com', '2026-11-10T01:00:00Z', 0.5, 0.10),
  ('ian@x.com', '2026-11-30T14:00:00Z', 0.5, 0.20),
  ('rob@x.com', '2026-12-01T01:00:00Z', 0.5, null),
  ('mel@x.com', '2026-12-01T01:00:00Z', 0.5, 0.30),
  ('weather-bot', '2026-12-02T01:00:00Z', 0.5, 0.05),
  ('ian@x.com', '2026-12-02T01:00:00Z', 0.5, 0);
insert into public.claude_calls (email, at, reserved_usd, cost_usd, comp) values ('mel@x.com', '2026-12-02T01:00:00Z', 0.5, 0.40, 'c_abc123_');
`);

const as = async (uid, email) => { await db.exec(`select set_config('test.uid', '${uid}', false), set_config('test.email', '${email}', false)`); };
const tryRun = async (sql) => { try { await db.query(sql); return true; } catch (e) { return false; } };

await as(IAN, 'ian@x.com');
ok(!(await tryRun(`select public.owner_overview()`)), 'a golfer cannot see the Owners area');

await as(MEL, 'mel@x.com');
const o = (await db.query(`select public.owner_overview() as o`)).rows[0].o;
const p = Object.fromEntries(o.people.map((x) => [x.email, x]));
ok(o.people.length === 4, 'everyone on the list is shown');
ok(p['mel@x.com'].groups.map((g) => g.prefix).join(',') === ',c_abc123_', 'Mel is in Manly Masters and the other comp');
ok(p['mel@x.com'].name === 'Mel W' && p['mel@x.com'].owner === true, 'named from her player, marked as owner');
ok(p['rob@x.com'].groups.length === 1 && p['rob@x.com'].groups[0].name === 'Rob C', "Rob's test-mode link is left out");
ok(p['new@x.com'].name === 'New Golfer' && p['new@x.com'].groups.length === 0, 'someone not linked yet shows the name they asked with');
ok(p['ian@x.com'].groups[0].player === 'pian', 'matches logins whatever the email case');

const s = (m, g) => o.spend.find((x) => x.month === m && x.group === g);
ok(Number(s('2026-11', '')?.cost) === 0.1 && s('2026-11', '').calls === 1, 'November: Ian in Manly Masters');
ok(Number(s('2026-12', '')?.cost) === 0.2, 'a late-November call in UTC counts in December, Sydney time');
ok(Number(s('2026-12', 'c_abc123_')?.cost) === 0.9, "December: Rob's call (reserved cost) and Mel's recorded comp call");
ok(Number(s('2026-12', null)?.cost) === 0.3, "Mel's older call can't be told (she's in two groups)");
ok(Number(s('2026-12', 'bot')?.cost) === 0.05, 'weather roasts sit on their own');
ok(!o.spend.some((x) => Number(x.cost) === 0), 'free calls are left out');

console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
