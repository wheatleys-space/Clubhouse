// Tests supabase/step21-owner-manage.sql in an in-memory Postgres (PGlite).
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
create table public.allowed_users (email text primary key, is_owner boolean not null default false, note text, added_at timestamptz default now());
create table public.access_requests (email text primary key, name text, status text default 'pending', decided_at timestamptz);
create function public.is_owner() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce((select is_owner from public.allowed_users where email = lower(coalesce(auth.jwt() ->> 'email', ''))), false) $$;
insert into public.allowed_users (email, is_owner) values ('dave@x.com', true), ('dm@x.com', true), ('ian@x.com', false);
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step21-owner-manage.sql'), 'utf8'));
const as = async (e) => { await db.exec(`select set_config('test.email', '${e}', false)`); };
const tryRun = async (sql) => { try { await db.query(sql); return true; } catch (e) { return false; } };
const owner = async (e) => (await db.query(`select is_owner from public.allowed_users where email = $1`, [e])).rows[0]?.is_owner;

await as('ian@x.com');
ok(!(await tryRun(`select public.owner_set('ian@x.com', true)`)), "a golfer can't make themselves an owner");
await as('dave@x.com');
ok(await tryRun(`select public.owner_set('Owner.Clubhouse@x.com', true)`) && await owner('owner.clubhouse@x.com') === true, 'an owner adds a new owner (email tidied)');
ok(await tryRun(`select public.owner_set('dm@x.com', false)`) && await owner('dm@x.com') === false, 'an owner stops someone being an owner (they can still sign in)');
ok(!(await tryRun(`select public.owner_set('dave@x.com', false)`)), "you can't remove yourself");
ok(!(await tryRun(`select public.owner_set('not an email', true)`)), 'a bad email is refused');
console.log(failed ? `${failed} failed` : 'All passed');
process.exit(failed ? 1 : 0);
