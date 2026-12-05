// Supabase Edge Function: backup
// ------------------------------------------------------------------
// Private backups in the Storage bucket "backups" (only the server key can read it).
// Two kinds:
//   * Full backups (owners): everything in every comp plus who has access. Weekly.
//       clubhouse-<when>.json
//   * Comp backups (that comp's admins, and owners): one comp's players, trips, scores,
//     bets, money, chat and settings.
//       comp-<main|id>/clubhouse-<main|id>-<when>[-reason].json
//     Made daily from a week before a trip until a day after it, after big moments
//     (a round finishing, Calcutta sales, bets, poker, payments: at most every 30 minutes),
//     and whenever an admin taps Back up now.
//
//   {}                                  daily from pg_cron (step 25)
//   {action:"event", scope, reason}     from the app after a big moment (any member of the comp)
//   {action:"list", scope?}             owners: full backups (no scope) or a comp's; admins: their comp's
//   {action:"now", scope?}              owners: full (no scope) or a comp; admins: their comp
//   {action:"restore", name, scope}     owners: any; admins: their comp from its own backups.
//                                       A safety backup is made first.

import { adminClient, CORS, reply } from "../_shared/server.ts";

const BUCKET = "backups";
const KEEP_FULL = 12, KEEP_COMP = 40;
const HOUR = 3_600_000, DAY = 24 * HOUR;
const SCOPE = /^(c_[a-z0-9]{1,40}_)?$/;
// deno-lint-ignore no-explicit-any
type Admin = any;

const keyOf = (scope: string) => (scope ? scope.slice(2, -1) : "main");
const folderOf = (scope: string) => `comp-${keyOf(scope)}`;
const stamp = (d: Date) => d.toISOString().slice(0, 16).replace(/[:T]/g, "-");
// Same rule as restore_in_scope in step 24
function inScope(coll: string, scope: string) {
  if (/^(c_[a-z0-9]+_)?t_/.test(coll)) return false;
  if (scope === "all") return true;
  if (scope === "") return !coll.startsWith("c_") && coll !== "comps" && coll !== "billing";
  return coll.startsWith(scope);
}

async function allRows(admin: Admin, table: string, cols: string, order: string) {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from(table).select(cols).order(order).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}
async function allDocs(admin: Admin) {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from("docs").select("collection,id,data,updated_at").order("collection").order("id").range(from, from + 999);
    if (error) throw new Error(`docs: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

async function listIn(admin: Admin, folder: string) {
  const { data, error } = await admin.storage.from(BUCKET).list(folder, { limit: 200, sortBy: { column: "name", order: "desc" } });
  if (error) throw new Error(error.message);
  return (data || []).filter((f: { name: string }) => /^clubhouse-.*\.json$/.test(f.name))
    .map((f: { name: string; created_at?: string; metadata?: { size?: number } }) => ({ ...f, path: folder ? `${folder}/${f.name}` : f.name }));
}
async function save(admin: Admin, path: string, obj: unknown) {
  const body = JSON.stringify(obj);
  const { error } = await admin.storage.from(BUCKET).upload(path, new Blob([body], { type: "application/json" }), { contentType: "application/json", upsert: true });
  if (error) throw new Error(error.message);
  return body.length;
}
async function prune(admin: Admin, folder: string, keep: number) {
  const files = await listIn(admin, folder);
  const old = files.slice(keep).map((f: { path: string }) => f.path);
  if (old.length) await admin.storage.from(BUCKET).remove(old);
}

async function fullBackup(admin: Admin, tag = "") {
  const docs = await allDocs(admin);
  const access = await allRows(admin, "allowed_users", "*", "email");
  const requests = await allRows(admin, "access_requests", "*", "email");
  const settings = await allRows(admin, "app_settings", "*", "key");
  const at = new Date();
  const name = `clubhouse-${stamp(at)}${tag ? "-" + tag : ""}.json`;
  const bytes = await save(admin, name, { kind: "clubhouse-backup", version: 1, scope: "all", at: at.toISOString(), docs, access, requests, settings });
  await prune(admin, "", KEEP_FULL);
  return { name, bytes, docs: docs.length };
}
async function compBackup(admin: Admin, scope: string, tag = "") {
  const docs = (await allDocs(admin)).filter((d) => inScope(String(d.collection), scope));
  const at = new Date();
  const k = keyOf(scope);
  const path = `${folderOf(scope)}/clubhouse-${k}-${stamp(at)}${tag ? "-" + tag.replace(/[^a-z0-9-]/gi, "").slice(0, 20).toLowerCase() : ""}.json`;
  const bytes = await save(admin, path, { kind: "clubhouse-backup", version: 1, scope, at: at.toISOString(), docs });
  await prune(admin, folderOf(scope), KEEP_COMP);
  return { name: path, bytes, docs: docs.length };
}
async function lastAt(admin: Admin, folder: string) {
  const f = (await listIn(admin, folder))[0];
  return f?.created_at ? Date.parse(f.created_at) : 0;
}

// Comps with a trip from a week before it starts until a day after it ends
async function busyComps(admin: Admin) {
  const docs = await allDocs(admin);
  const today = new Date(Date.now() + 10 * HOUR).toISOString().slice(0, 10); // about Sydney
  const add = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * DAY).toISOString().slice(0, 10);
  const out = new Set<string>();
  for (const d of docs) {
    const m = /^(c_[a-z0-9]+_)?trips$/.exec(String(d.collection));
    if (!m) continue;
    // deno-lint-ignore no-explicit-any
    const t = (d.data || {}) as any;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(t.start || "")) || t.imported) continue;
    const end = /^\d{4}-\d{2}-\d{2}$/.test(String(t.end || "")) ? t.end : add(t.start, 4);
    if (today >= add(t.start, -7) && today <= add(end, 1)) out.add(m[1] || "");
  }
  return [...out];
}

async function signedIn(admin: Admin, req: Request) {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  const email = u?.user?.email?.toLowerCase();
  if (!email) return null;
  const { data: me } = await admin.from("allowed_users").select("is_owner").eq("email", email).maybeSingle();
  if (!me) return null;
  return { uid: String(u.user.id), email, owner: !!me.is_owner };
}
async function isCompAdmin(admin: Admin, uid: string, scope: string) {
  if (scope) {
    const { data: c } = await admin.from("docs").select("data").eq("collection", "comps").eq("id", keyOf(scope)).maybeSingle();
    if (c?.data?.createdBy === uid) return true;
  }
  const { data: cfg } = await admin.from("docs").select("data").eq("collection", scope + "config").eq("id", "main").maybeSingle();
  const admins: string[] = Array.isArray(cfg?.data?.roles?.admin) ? cfg.data.roles.admin.map(String) : [];
  const { data: mem } = await admin.from("docs").select("data").eq("collection", scope + "members").eq("id", uid).maybeSingle();
  if (!admins.length) return !!mem; // no admin yet: open, as in the app
  return !!mem && admins.includes(String(mem.data?.playerId || ""));
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method", message: "POST only" });
  const admin = adminClient();
  // deno-lint-ignore no-explicit-any
  let body: any = {};
  try { body = await req.json(); } catch { /* the daily call sends {} */ }

  try {
    // ---- daily job: weekly full backup, and daily comp backups around trips
    if (!body.action) {
      const done: string[] = [];
      if (Date.now() - (await lastAt(admin, "")) > 6 * DAY) done.push((await fullBackup(admin)).name);
      for (const scope of await busyComps(admin)) {
        if (Date.now() - (await lastAt(admin, folderOf(scope))) > 20 * HOUR) done.push((await compBackup(admin, scope, "daily")).name);
      }
      return reply(200, { made: done });
    }

    const me = await signedIn(admin, req);
    if (!me) return reply(401, { code: "unauthenticated", message: "Please sign in" });
    const scope = body.scope == null ? null : String(body.scope);
    if (scope != null && !SCOPE.test(scope)) return reply(400, { code: "bad_request", message: "Pick a comp" });
    const canComp = async (s: string) => me.owner || (await isCompAdmin(admin, me.uid, s));

    // ---- after a big moment: any member of the comp, at most every 30 minutes
    if (body.action === "event") {
      if (scope == null) return reply(400, { code: "bad_request" });
      const { data: mem } = await admin.from("docs").select("id").eq("collection", scope + "members").eq("id", me.uid).maybeSingle();
      if (!mem && !me.owner) return reply(403, { code: "forbidden" });
      if (Date.now() - (await lastAt(admin, folderOf(scope))) < 30 * 60_000) return reply(200, { made: false, reason: "recent" });
      return reply(200, { made: true, ...(await compBackup(admin, scope, String(body.reason || "event"))) });
    }

    if (body.action === "list") {
      if (scope == null && !me.owner) return reply(403, { code: "forbidden", message: "Only an owner can see full backups" });
      if (scope != null && !(await canComp(scope))) return reply(403, { code: "forbidden", message: "Only this comp's admins can see its backups" });
      const files = await listIn(admin, scope == null ? "" : folderOf(scope));
      const links = await Promise.all(files.map(async (f: { path: string; created_at?: string; metadata?: { size?: number } }) => {
        const { data } = await admin.storage.from(BUCKET).createSignedUrl(f.path, 3600, { download: true });
        return { name: f.path, at: f.created_at || null, bytes: f.metadata?.size || null, url: data?.signedUrl || null };
      }));
      return reply(200, { backups: links });
    }

    if (body.action === "now") {
      if (scope == null) {
        if (!me.owner) return reply(403, { code: "forbidden", message: "Only an owner can do this" });
        return reply(200, { made: true, ...(await fullBackup(admin)) });
      }
      if (!(await canComp(scope))) return reply(403, { code: "forbidden", message: "Only this comp's admins can back it up" });
      return reply(200, { made: true, ...(await compBackup(admin, scope, "manual")) });
    }

    if (body.action === "restore") {
      const name = String(body.name || ""), to = String(body.scope ?? "");
      if (!(to === "all" || SCOPE.test(to))) return reply(400, { code: "bad_request", message: "Pick a comp" });
      const isFull = /^clubhouse-[0-9a-z-]+\.json$/.test(name);
      const isComp = /^comp-[a-z0-9]+\/clubhouse-[0-9a-z-]+\.json$/.test(name);
      if (!isFull && !isComp) return reply(400, { code: "bad_request", message: "Pick a backup" });
      if (!me.owner) {
        // Admins: their own comp, from its own backups
        if (to === "all" || !isComp || !name.startsWith(folderOf(to) + "/") || !(await isCompAdmin(admin, me.uid, to))) {
          return reply(403, { code: "forbidden", message: "Admins can restore their own comp from its own backups" });
        }
      }
      if (isComp && !name.startsWith(folderOf(to) + "/")) return reply(400, { code: "bad_request", message: "That backup is for a different comp" });
      const { data: file, error: dErr } = await admin.storage.from(BUCKET).download(name);
      if (dErr || !file) return reply(404, { code: "not_found", message: "That backup wasn't found" });
      const saved = JSON.parse(await file.text());
      if (saved?.kind !== "clubhouse-backup" || !Array.isArray(saved.docs)) return reply(400, { code: "bad_request", message: "That isn't a Clubhouse backup" });
      const safety = to === "all" ? await fullBackup(admin, "before-restore") : await compBackup(admin, to, "before-restore");
      const { data: r, error: rErr } = await admin.rpc("restore_docs", { p_scope: to, p_docs: saved.docs });
      if (rErr) {
        if (/restore_docs|schema cache|PGRST202/i.test(rErr.message || "")) return reply(503, { code: "step", message: "Run step 24 in Supabase first" });
        throw new Error(rErr.message);
      }
      console.log("restore", me.email, name, to || "main", JSON.stringify(r));
      return reply(200, { restored: true, from: saved.at, safety: safety.name, ...r });
    }
    return reply(400, { code: "bad_request", message: "Unknown action" });
  } catch (e) {
    console.error("backup", e);
    const msg = String((e as Error)?.message || e);
    if (/bucket not found/i.test(msg)) return reply(503, { code: "step", message: "Run step 23 in Supabase first" });
    return reply(500, { code: "failed", message: "The backup didn't work: " + msg });
  }
});
