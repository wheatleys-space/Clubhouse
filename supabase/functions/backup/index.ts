// Supabase Edge Function: backup
// ------------------------------------------------------------------
// Weekly backups of everything in the Clubhouse (every comp's players, trips,
// scores, bets, money, chat and settings, plus who has access) to a private
// Storage bucket called "backups". Only the server key can read that bucket.
//
//   {}                    from pg_cron each week (step 23): makes a backup if the
//                         last one is more than 6 days old, so extra calls do nothing
//   {action: "list"}      owner only: the backups, with download links for an hour
//   {action: "now"}       owner only: make a backup straight away
//   {action: "restore", name, scope}
//                         owner only: put one comp ('' Manly Masters, 'c_xxx_') or 'all' back to
//                         that backup, after first making a safety backup of how things are now
//
// Keeps the newest 12 (about three months). Nothing here ever goes in the repo.

import { adminClient, CORS, reply } from "../_shared/server.ts";

const BUCKET = "backups";
const KEEP = 12;
const DAY = 86_400_000;

// deno-lint-ignore no-explicit-any
async function allRows(admin: any, table: string, cols: string, order: string) {
  const out: unknown[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await admin.from(table).select(cols).order(order).range(from, from + 999);
    if (error) throw new Error(`${table}: ${error.message}`);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

// deno-lint-ignore no-explicit-any
async function listBackups(admin: any) {
  const { data, error } = await admin.storage.from(BUCKET).list("", { limit: 100, sortBy: { column: "name", order: "desc" } });
  if (error) throw new Error(error.message);
  return (data || []).filter((f: { name: string }) => /^clubhouse-.*\.json$/.test(f.name));
}

// deno-lint-ignore no-explicit-any
async function makeBackup(admin: any, tag = "") {
  const docs = await allRows(admin, "docs", "collection,id,data,updated_at", "collection");
  const access = await allRows(admin, "allowed_users", "*", "email");
  const requests = await allRows(admin, "access_requests", "*", "email");
  const settings = await allRows(admin, "app_settings", "*", "key");
  const at = new Date();
  const body = JSON.stringify({ kind: "clubhouse-backup", version: 1, at: at.toISOString(), docs, access, requests, settings });
  const name = `clubhouse-${at.toISOString().slice(0, 16).replace(/[:T]/g, "-")}${tag ? "-" + tag : ""}.json`;
  const { error } = await admin.storage.from(BUCKET).upload(name, new Blob([body], { type: "application/json" }), { contentType: "application/json", upsert: true });
  if (error) throw new Error(error.message);
  // Keep the newest few
  const files = await listBackups(admin);
  const old = files.slice(KEEP).map((f: { name: string }) => f.name);
  if (old.length) await admin.storage.from(BUCKET).remove(old);
  return { name, bytes: body.length, docs: docs.length };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method", message: "POST only" });
  const admin = adminClient();
  let body: { action?: string } = {};
  try { body = await req.json(); } catch { /* the weekly call sends {} */ }

  try {
    if (!body.action) {
      const files = await listBackups(admin);
      const last = files[0]?.created_at ? Date.parse(files[0].created_at) : 0;
      if (Date.now() - last < 6 * DAY) return reply(200, { made: false, reason: "recent" });
      return reply(200, { made: true, ...(await makeBackup(admin)) });
    }

    // Owner only from here
    const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: u } = await admin.auth.getUser(jwt);
    const email = u?.user?.email?.toLowerCase();
    if (!email) return reply(401, { code: "unauthenticated", message: "Please sign in" });
    const { data: me } = await admin.from("allowed_users").select("is_owner").eq("email", email).maybeSingle();
    if (!me?.is_owner) return reply(403, { code: "forbidden", message: "Only an owner can do this" });

    if (body.action === "now") return reply(200, { made: true, ...(await makeBackup(admin)) });
    if (body.action === "restore") {
      // deno-lint-ignore no-explicit-any
      const b = body as any;
      const name = String(b.name || ""), scope = String(b.scope ?? "");
      if (!/^clubhouse-[0-9a-z-]+\.json$/.test(name)) return reply(400, { code: "bad_request", message: "Pick a backup" });
      if (!(scope === "all" || /^(c_[a-z0-9]{1,40}_)?$/.test(scope))) return reply(400, { code: "bad_request", message: "Pick a comp" });
      const { data: file, error: dErr } = await admin.storage.from(BUCKET).download(name);
      if (dErr || !file) return reply(404, { code: "not_found", message: "That backup wasn't found" });
      const saved = JSON.parse(await file.text());
      if (saved?.kind !== "clubhouse-backup" || !Array.isArray(saved.docs)) return reply(400, { code: "bad_request", message: "That isn't a Clubhouse backup" });
      const safety = await makeBackup(admin, "before-restore");
      const { data: r, error: rErr } = await admin.rpc("restore_docs", { p_scope: scope, p_docs: saved.docs });
      if (rErr) {
        if (/restore_docs|schema cache|PGRST202/i.test(rErr.message || "")) return reply(503, { code: "step", message: "Run step 24 in Supabase first" });
        throw new Error(rErr.message);
      }
      console.log("restore", email, name, scope || "main", JSON.stringify(r));
      return reply(200, { restored: true, from: saved.at, safety: safety.name, ...r });
    }
    if (body.action === "list") {
      const files = await listBackups(admin);
      const links = await Promise.all(files.map(async (f: { name: string; created_at?: string; metadata?: { size?: number } }) => {
        const { data } = await admin.storage.from(BUCKET).createSignedUrl(f.name, 3600, { download: true });
        return { name: f.name, at: f.created_at || null, bytes: f.metadata?.size || null, url: data?.signedUrl || null };
      }));
      return reply(200, { backups: links });
    }
    return reply(400, { code: "bad_request", message: "Unknown action" });
  } catch (e) {
    console.error("backup", e);
    const msg = String((e as Error)?.message || e);
    if (/bucket not found|not found/i.test(msg)) return reply(503, { code: "step", message: "Run step 23 in Supabase first" });
    return reply(500, { code: "failed", message: "The backup didn't work: " + msg });
  }
});
