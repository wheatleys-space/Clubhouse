// Tests supabase/step24-restore.sql in an in-memory Postgres (PGlite).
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
create schema net; create table net.calls (body jsonb);
create function net.http_post(url text, headers jsonb, body jsonb, timeout_milliseconds int) returns bigint language sql as $$ insert into net.calls values (body); select 1::bigint $$;
create role authenticated; create role anon; create role service_role;
create table public.docs (collection text not null, id text not null, data jsonb not null default '{}', updated_at timestamptz not null default now(), primary key (collection, id));
create table public.allowed_users (email text primary key, is_owner boolean default false);
insert into public.allowed_users values ('mel@x.com', true);
`);
await db.exec(fs.readFileSync(path.join(root, 'supabase/step24-restore.sql'), 'utf8'));
await db.exec(`create trigger docs_push after insert on public.docs for each row execute function public.docs_push();`);

const put = (c, i, d) => db.query(`insert into docs (collection, id, data) values ($1,$2,$3) on conflict (collection,id) do update set data = excluded.data`, [c, i, JSON.stringify(d)]);
const get = async (c, i) => (await db.query(`select data from docs where collection=$1 and id=$2`, [c, i])).rows[0]?.data;
const count = async (re) => Number((await db.query(`select count(*)::int n from docs where collection ~ $1`, [re])).rows[0].n);

// The backup, taken earlier
const backup = [
  { collection: 'players', id: 'p1', data: { name: 'Brett' } },
  { collection: 'scores', id: 's1', data: { gross: [4, 5] } },
  { collection: 'messages', id: 'm1', data: { pid: 'p1', text: 'Breaking 90' } },
  { collection: 'c_abc_players', id: 'q1', data: { name: 'Other comp' } },
  { collection: 't_players', id: 'tp', data: { name: 'Test copy (backup)' } },
  { collection: 'comps', id: 'abc', data: { name: 'ABC' } },
];
// What's there now: Brett renamed, s1 deleted, a new score, the message deleted, the other comp changed, test copy changed
await put('players', 'p1', { name: 'Brett (oops)' });
await put('scores', 's2', { gross: [9] });
await put('c_abc_players', 'q1', { name: 'Changed' });
await put('t_players', 'tp', { name: 'Test copy (now)' });
await put('comps', 'abc', { name: 'ABC renamed' });
await db.exec(`delete from net.calls`);

const r = (await db.query(`select restore_docs('', $1::jsonb) r`, [JSON.stringify(backup)])).rows[0].r;
ok((await get('players', 'p1')).name === 'Brett', 'a changed record is put back');
ok((await get('scores', 's1')) && !(await get('scores', 's2')), 'a deleted record comes back and one added since is removed');
ok((await get('messages', 'm1'))?.text === 'Breaking 90', 'a deleted chat message comes back');
ok(Number((await db.query(`select count(*)::int n from net.calls`)).rows[0].n) === 0, "restored chat messages don't send notifications");
ok((await get('c_abc_players', 'q1')).name === 'Changed', "restoring Manly Masters leaves other comps alone");
ok((await get('comps', 'abc')).name === 'ABC renamed', 'restoring one comp leaves the list of comps alone');
ok((await get('t_players', 'tp')).name === 'Test copy (now)', 'Test mode copies are never touched');
ok(r.removed === 1 && r.put_back >= 3, 'it reports what changed');

await db.query(`select restore_docs('c_abc_', $1::jsonb)`, [JSON.stringify(backup)]);
ok((await get('c_abc_players', 'q1')).name === 'Other comp', 'one other comp can be restored on its own');

await put('players', 'p1', { name: 'Again' });
await db.query(`select restore_docs('all', $1::jsonb)`, [JSON.stringify(backup)]);
ok((await get('players', 'p1')).name === 'Brett' && (await get('comps', 'abc')).name === 'ABC', 'everything can be restored at once');
ok((await get('t_players', 'tp')).name === 'Test copy (now)', '...still without touching Test mode');
ok(Number((await db.query(`select count(*)::int n from allowed_users`)).rows[0].n) === 1, 'who has access is never touched');

await db.exec(`insert into docs values ('messages', 'm2', '{"pid":"p1","text":"new"}', now())`);
ok(Number((await db.query(`select count(*)::int n from net.calls`)).rows[0].n) === 1, 'new chat messages still send notifications afterwards');

let bad = false; try { await db.query(`select restore_docs('players; drop', '[]'::jsonb)`); } catch (e) { bad = /Unknown comp/.test(e.message); }
ok(bad, 'an unknown comp is refused');

console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
