// Tests supabase/step31-my-usage.sql in an in-memory Postgres (PGlite).
// Run: node tests/db/my-usage.test.mjs (from the repo root, with @electric-sql/pglite on the module path)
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
create schema auth;
create function auth.jwt() returns jsonb language sql stable as $$
  select case when nullif(current_setting('test.email', true), '') is null then null
              else jsonb_build_object('email', current_setting('test.email', true)) end $$;
create role authenticated; create role anon;
create table public.allowed_users (email text primary key, is_owner boolean not null default false);
create function public.is_allowed() returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))) $$;
create table public.claude_calls (id bigint generated always as identity primary key, email text not null, at timestamptz not null default now(),
  reserved_usd numeric(10,4) not null, cost_usd numeric(10,4), comp text, trip text);
insert into public.allowed_users values ('a@x.com', false), ('b@x.com', false);
create table public.docs (collection text not null, id text not null, data jsonb, primary key (collection, id));
insert into public.docs values ('billing', '_owner', '{"usdPerAud": 0.66, "products": {}}');
insert into public.claude_calls (email, reserved_usd, cost_usd, trip) values
  ('a@x.com', 0.05, 0.02, 'personal-coach'), ('a@x.com', 0.05, 0.03, 'personal-coach'), ('a@x.com', 0.05, 0.04, 'personal-virtual'),
  ('a@x.com', 0.05, 0.01, 'trip123'), ('a@x.com', 0.05, 0.01, null), ('b@x.com', 0.05, 0.50, 'personal-coach');
insert into public.claude_calls (email, at, reserved_usd, cost_usd, trip) values ('a@x.com', now() - interval '40 days', 0.05, 0.07, 'personal-scan');
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step31-my-usage.sql'), 'utf8'));
const as = async (email) => { await db.exec(`select set_config('test.email', '${email}', false)`); return (await db.query('select public.my_claude_usage() as u')).rows[0].u; };
const a = await as('a@x.com');
const k = Object.fromEntries(a.by_kind.map(x => [x.kind, x]));
ok(k['personal-coach'] && k['personal-coach'].calls === 2 && Math.abs(k['personal-coach'].cost - 0.05) < 1e-9, 'Coach calls this month are counted together');
ok(k['personal-virtual'] && k['clubhouse'] && k['clubhouse'].calls === 2, 'Main app calls count as Clubhouse, Personal app by feature');
ok(!k['personal-scan'], 'Last month is not in this month');
ok(a.months.length === 2 && a.months.some(m => Math.abs(m.personal - 0.07) < 1e-9), 'Monthly history includes last month, with the Personal app share');
ok(!JSON.stringify(a).includes('0.5'), "Someone else's usage is never included");
ok(Number(a.usd_per_aud) === 0.66, "Uses the owner's exchange rate");
ok((await as('nobody@x.com')) === null, 'Someone not on the list gets nothing');
if (failed) { console.log(failed + ' failed'); process.exit(1); } else console.log('All passed');
