// Supabase Edge Function: photo
// ------------------------------------------------------------------
// Photos are private (step 29). The app asks this function for signed links to the photos on
// the page: { paths: ["c/main/2026-12/x.jpg", ...] } -> { urls: { path: signedUrl } }.
// It checks the person is signed in and which comps they belong to (the same rule as the
// database: ch_my_scopes), then signs the links with the server key. A photo from a comp
// they're not in is simply left out.
//
// Uploads come here too: { action: "upload", comp, type, data (base64) } -> { id: path }.
// The photo is filed under its comp (c/<comp>/...), and only that comp's members can upload to it.

import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { adminClient, CORS, reply } from "../_shared/server.ts";

const BUCKET = "clubhouse";
const TTL = 7 * 86400;
const PATH = /^[A-Za-z0-9/_.-]{1,200}$/;

// c/main/... = Manly Masters, c/<id>/... = that comp, anything older is shared.
function scopeOf(p: string): string {
  if (p.startsWith("c/main/")) return "";
  const m = /^c\/([a-z0-9]+)\//.exec(p);
  return m ? `c_${m[1]}_` : "*";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const anon = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!token || !anon) return reply(401, { code: "signin" });

  let body: { paths?: unknown; action?: string; comp?: string; type?: string; data?: string } = {};
  try { body = await req.json(); } catch { /* bad body */ }
  const user = createClient(Deno.env.get("SUPABASE_URL")!, anon, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } } });

  if (body.action === "upload") {
    const comp = String(body.comp || "main").toLowerCase();
    if (!/^[a-z0-9]{1,40}$/.test(comp)) return reply(400, { code: "bad_comp" });
    const type = String(body.type || "image/jpeg").toLowerCase();
    const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/gif": "gif" } as Record<string, string>)[type];
    if (!ext) return reply(400, { code: "bad_type" });
    let bytes: Uint8Array;
    try { bytes = Uint8Array.from(atob(String(body.data || "")), (c) => c.charCodeAt(0)); } catch { return reply(400, { code: "bad_data" }); }
    if (!bytes.length) return reply(400, { code: "bad_data" });
    if (bytes.length > 6 * 1024 * 1024) return reply(413, { code: "too_large" });
    const [own, sc] = await Promise.all([user.rpc("is_owner"), user.rpc("ch_my_scopes")]);
    const scopes: string[] = Array.isArray(sc.data) ? sc.data : [];
    if (own.data !== true && !scopes.includes(comp === "main" ? "" : `c_${comp}_`)) return reply(403, { code: "not_your_comp" });
    const path = `c/${comp}/${new Date().toISOString().slice(0, 7)}/${crypto.randomUUID()}.${ext}`;
    const { error } = await adminClient().storage.from(BUCKET).upload(path, bytes, { contentType: type, cacheControl: "31536000", upsert: false });
    if (error) { console.error("upload", error.message); return reply(500, { code: "unavailable", detail: error.message.slice(0, 120) }); }
    return reply(200, { id: path });
  }
  const paths = [...new Set((Array.isArray(body.paths) ? body.paths : []).map(String).filter((p) => PATH.test(p) && !p.includes("..")))].slice(0, 100);
  if (!paths.length) return reply(200, { urls: {} });

  // Ask the database, as this person, which comps they can see.
  const [own, sc] = await Promise.all([user.rpc("is_owner"), user.rpc("ch_my_scopes")]);
  if (own.error && sc.error) return reply(401, { code: "signin" });
  const scopes: string[] = Array.isArray(sc.data) ? sc.data : [];
  const ok = paths.filter((p) => own.data === true || scopes.includes(scopeOf(p)));
  if (!ok.length) return reply(200, { urls: {} });

  const { data, error } = await adminClient().storage.from(BUCKET).createSignedUrls(ok, TTL);
  if (error) { console.error("sign", error.message); return reply(500, { code: "unavailable", detail: error.message.slice(0, 120) }); }
  const urls: Record<string, string> = {};
  for (const d of data || []) if (d.path && d.signedUrl) urls[d.path] = d.signedUrl;
  return reply(200, { urls });
});
