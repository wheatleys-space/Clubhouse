// Supabase Edge Function: owner
// ------------------------------------------------------------------
// The figures behind the Owner page's analytics, worked out here so the page stays quick with any
// number of comps: { action: "stats" } -> every comp, its weekends, trip pass fees, Clubhouse Pro Shop
// orders and Claude's cost, grouped by comp, weekend and month. Owners only.

import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { adminClient, CORS, reply } from "../_shared/server.ts";

// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;
const TRIPS = /^(c_([a-z0-9]{1,40})_)?trips$/;
const keyOfPrefix = (p: string | null) => (p === "" ? "main" : (/^c_([a-z0-9]{1,40})_$/.exec(p || "") || [])[1] || null);
const n2 = (v: number) => Math.round(v * 100) / 100;

// Read every row of a query, a page at a time (Supabase returns 1,000 at most per request).
// deno-lint-ignore no-explicit-any
async function all(q: () => any, cap = 200000): Promise<Obj[]> {
  const out: Obj[] = [];
  for (let from = 0; from < cap; from += 1000) {
    const { data, error } = await q().range(from, from + 999);
    if (error) throw new Error(error.message);
    out.push(...(data || []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const anon = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!token || !anon) return reply(401, { code: "signin" });
  const user = createClient(Deno.env.get("SUPABASE_URL")!, anon, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } } });
  const { data: own } = await user.rpc("is_owner");
  if (own !== true) return reply(403, { code: "owner_only" });
  let body: Obj = {};
  try { body = await req.json(); } catch { /* empty */ }
  if (body.action !== "stats") return reply(400, { code: "bad_request" });
  const admin = adminClient();

  try {
    // Comps (Manly Masters is "main")
    const compRows = await all(() => admin.from("docs").select("id,data->name,data->createdTs").eq("collection", "comps"));
    const comps: Obj[] = [{ key: "main", name: "Manly Masters", created: null }];
    for (const r of compRows) if (r.id !== "main" && /^[a-z0-9]{1,40}$/.test(r.id)) comps.push({ key: r.id, name: String(r.name || r.id).slice(0, 60), created: Number(r.createdTs) || null });

    // Every weekend in every comp (not Test mode copies)
    const tripRows = await all(() => admin.from("docs").select("id,collection,data->name,data->start,data->end,data->players,data->imported,data->virtual,data->status").like("collection", "%trips"));
    const trips: Obj[] = [];
    for (const r of tripRows) {
      const m = TRIPS.exec(String(r.collection));
      if (!m || r.imported || r.virtual) continue;
      trips.push({ key: m[2] || "main", id: r.id, name: String(r.name || "Trip").slice(0, 80), start: r.start || null, end: r.end || null, golfers: Array.isArray(r.players) ? r.players.length : 0, done: r.status === "complete" });
    }

    // Trip pass fees and Clubhouse Pro Shop orders, from each comp's billing record
    const billRows = await all(() => admin.from("docs").select("id,data").eq("collection", "billing"));
    const passes: Obj[] = [], shop: Obj[] = [], plans: Obj = {};
    for (const r of billRows) {
      if (r.id.startsWith("_") || r.id === "settings") continue;
      const d = r.data || {};
      plans[r.id] = { plan: d.plan || null, pp: d.pp ?? null, cap: d.cap ?? null };
      for (const [trip, x] of Object.entries(d.passes || {}) as [string, Obj][]) {
        if (!x) continue;
        passes.push({ key: r.id, trip, amount: Number(x.amount) || 0, ts: Number(x.ts) || null, method: x.method || "manual", paying: Array.isArray(x.paying) ? x.paying.length : null, free: Array.isArray(x.free) ? x.free.length : null });
      }
      for (const [trip, o] of Object.entries(d.shop || {}) as [string, Obj][]) {
        if (!o || !o.paidAt) continue;
        shop.push({ key: r.id, trip, amount: Number(o.amount) || 0, total: Number(o.total) || 0, ts: Number(o.paidAt) || null, status: o.status || "paid", lines: (o.lines || []).map((l: Obj) => ({ k: String(l.k || ""), n: Number(l.n) || 0, price: Number(l.price) || 0 })) });
      }
    }

    // Claude's cost: by comp, weekend and month (each call is logged with its comp and trip)
    const from = typeof body.from === "string" && /^\d{4}-\d{2}-\d{2}/.test(body.from) ? body.from : "2000-01-01";
    const calls = await all(() => admin.from("claude_calls").select("comp,trip,at,cost_usd,reserved_usd").gte("at", from).order("id", { ascending: true }));
    const cl: Record<string, Obj> = {};
    for (const c of calls) {
      const cost = Number(c.cost_usd ?? c.reserved_usd) || 0;
      if (!(cost > 0)) continue;
      const key = keyOfPrefix(c.comp) || (c.comp === "bot" ? "bot" : "other");
      const month = String(c.at || "").slice(0, 7);
      const id = `${key}|${c.trip || ""}|${month}`;
      (cl[id] = cl[id] || { key, trip: c.trip || null, month, usd: 0, calls: 0 }).usd += cost;
      cl[id].calls++;
    }
    const claude = Object.values(cl).map((x) => ({ ...x, usd: Math.round(x.usd * 10000) / 10000 }));

    return reply(200, { at: Date.now(), comps, trips, plans, passes, shop: shop.map((s) => ({ ...s, amount: n2(s.amount) })), claude });
  } catch (e) {
    console.error("stats", (e as Error).message);
    return reply(500, { code: "stats", detail: String((e as Error).message).slice(0, 160) });
  }
});
