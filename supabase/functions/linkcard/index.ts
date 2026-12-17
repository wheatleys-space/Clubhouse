// Supabase Edge Function: linkcard
// ------------------------------------------------------------------
// "Paste a Golfshot link": the golfer copies a scorecard share link from a
// golf app (Golfshot shares tourcaddie.onelink.me links) and pastes it into
// the Personal app. This opens the link, finds the scorecard picture behind
// it (the page's preview image), and sends it back so Claude can read it in
// the app, exactly like an uploaded photo of the card.
//
// POST { url }  (signed in, on the approved list)
//   -> { image: base64, media_type, title, final_url }
//   -> 422 { code: "no_image", message, title, text } when the page has no picture
//
// Only public https web addresses are opened (no IP addresses or local names),
// redirects are followed by hand and checked the same way, and downloads are
// size-limited.

import { adminClient, CORS, reply } from "../_shared/server.ts";

const MAX_PAGE = 2_000_000;
const MAX_IMAGE = 8_000_000;
const UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

function safeUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== "https:") return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes(".") || h === "localhost" || h.endsWith(".local") || h.endsWith(".internal")) return null;
  if (/^[\d.]+$/.test(h) || h.includes(":") || h.startsWith("[")) return null; // IP addresses
  return u;
}

async function getLimited(url: URL, max: number, accept: string) {
  let cur = url;
  for (let hop = 0; hop < 6; hop++) {
    const r = await fetch(cur, { redirect: "manual", headers: { "User-Agent": UA, Accept: accept }, signal: AbortSignal.timeout(12_000) });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      const next = loc ? safeUrl(new URL(loc, cur).toString()) : null;
      await r.body?.cancel();
      if (!next) throw new Error("redirect");
      cur = next;
      continue;
    }
    if (!r.ok) { await r.body?.cancel(); throw new Error("status " + r.status); }
    const len = Number(r.headers.get("content-length") || 0);
    if (len > max) { await r.body?.cancel(); throw new Error("too big"); }
    const reader = r.body!.getReader();
    const parts: Uint8Array[] = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > max) { await reader.cancel(); throw new Error("too big"); }
      parts.push(value);
    }
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return { bytes: out, type: (r.headers.get("content-type") || "").split(";")[0].trim().toLowerCase(), url: cur };
  }
  throw new Error("too many redirects");
}

const meta = (html: string, key: string) => {
  const re1 = new RegExp(`<meta[^>]+(?:property|name)=["']${key}["'][^>]*content=["']([^"']+)["']`, "i");
  const re2 = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']${key}["']`, "i");
  const m = html.match(re1) || html.match(re2);
  return m ? m[1].replace(/&amp;/g, "&") : "";
};

function b64(bytes: Uint8Array) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
  return btoa(s);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const admin = adminClient();
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  const email = u?.user?.email?.toLowerCase();
  if (!email) return reply(401, { code: "unauthenticated", message: "Please sign in" });
  const { data: allowed } = await admin.from("allowed_users").select("email").eq("email", email).maybeSingle();
  if (!allowed) return reply(403, { code: "forbidden", message: "Not on the list" });

  let body: { url?: string } = {};
  try { body = await req.json(); } catch { /* empty */ }
  const found = String(body.url || "").match(/https:\/\/[^\s"'<>]+/);
  const start = found ? safeUrl(found[0]) : null;
  if (!start) return reply(400, { code: "bad_url", message: "That doesn't look like a web link. Copy the link from the golf app's Share button and paste it in." });

  let page;
  try { page = await getLimited(start, MAX_PAGE, "text/html,image/*;q=0.9,*/*;q=0.5"); }
  catch (e) { return reply(502, { code: "fetch_failed", message: "Couldn't open that link (" + String((e as Error).message || e) + "). Try a screenshot instead." }); }

  // The link might point straight at a picture.
  if (page.type.startsWith("image/")) {
    return reply(200, { image: b64(page.bytes), media_type: page.type, title: "", final_url: page.url.toString() });
  }
  const html = new TextDecoder().decode(page.bytes);
  const title = (meta(html, "og:title") || (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || "").trim().slice(0, 200);
  const imgRaw = meta(html, "og:image:secure_url") || meta(html, "og:image") || meta(html, "twitter:image") || meta(html, "twitter:image:src");
  const imgUrl = imgRaw ? safeUrl(new URL(imgRaw, page.url).toString()) : null;
  if (!imgUrl) {
    const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 3000);
    return reply(422, { code: "no_image", message: "That page has no scorecard picture we can read. Try a screenshot instead.", title, text });
  }
  try {
    const img = await getLimited(imgUrl, MAX_IMAGE, "image/*");
    const t = /^image\/(jpeg|png|gif|webp)$/.test(img.type) ? img.type : "image/jpeg";
    return reply(200, { image: b64(img.bytes), media_type: t, title, final_url: page.url.toString() });
  } catch (e) {
    return reply(502, { code: "image_failed", message: "Found the scorecard but couldn't download its picture (" + String((e as Error).message || e) + "). Try a screenshot instead.", title });
  }
});
