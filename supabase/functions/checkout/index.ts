// Supabase Edge Function: checkout
// ------------------------------------------------------------------
// Starts a Stripe Checkout for a trip pass: { prefix, trip } -> { url }.
// The price is worked out here from the database (never trusted from the phone), the person
// must belong to that comp, and the pass mustn't already be paid. The card details go to
// Stripe's own page; the Clubhouse never sees them. The `stripe` function marks the pass paid
// when Stripe says the payment went through.
//
// Secret needed (Supabase › Edge Functions › Secrets): STRIPE_SECRET_KEY.

import { createClient } from "npm:@supabase/supabase-js@2.118.0";
import { adminClient, CORS, reply } from "../_shared/server.ts";
import { formEncode, planOf } from "../_shared/stripe.ts";
import { markUsed, passQuote, passSplit } from "../_shared/pass.ts";
import { privGet } from "../_shared/private.ts";
import { shopOrder } from "../_shared/shop.ts";

const APP = "https://theclubhousegolfweekend.com/";
const PREFIX = /^(c_[a-z0-9]{1,40}_)?$/;
const TRIP = /^[A-Za-z0-9_-]{1,80}$/;
// Merch golfers pay for themselves (the jug and jacket are group orders on the trip expenses).
const MERCH_PRICE: Record<string, number> = { cap: 35, shirt: 85, stubby: 15, towel: 30 };
const MERCH_NAME: Record<string, string> = { cap: "cap", shirt: "golf polo", stubby: "stubby holder", towel: "golf towel" };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY") || "";
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const anon = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!token || !anon) return reply(401, { code: "signin" });

  let body: { prefix?: string; trip?: string; merch?: string; shop?: boolean; shopSync?: boolean; quote?: boolean } = {};
  try { body = await req.json(); } catch { /* bad body */ }
  const prefix = String(body.prefix || ""), trip = String(body.trip || "");
  const merch = String(body.merch || "");
  if (!PREFIX.test(prefix) || (!merch && !TRIP.test(trip)) || (merch && !MERCH_PRICE[merch])) return reply(400, { code: "bad_request" });
  const key = prefix ? prefix.slice(2, -1) : "main";

  // Who is this, and are they in this comp? Asked of the database as them.
  const user = createClient(Deno.env.get("SUPABASE_URL")!, anon, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } } });
  const { data: who } = await user.auth.getUser(token);
  const uid = who?.user?.id, email = who?.user?.email || "";
  if (!uid) return reply(401, { code: "signin" });
  const [own, sc] = await Promise.all([user.rpc("is_owner"), user.rpc("ch_my_scopes")]);
  const scopes: string[] = Array.isArray(sc.data) ? sc.data : [];
  if (own.data !== true && !scopes.includes(prefix)) return reply(403, { code: "not_your_comp" });

  const admin = adminClient();
  const get = async (collection: string, id: string) => (await admin.from("docs").select("data").eq("collection", collection).eq("id", id).maybeSingle()).data?.data || null;
  if (!body.quote && !stripeKey) return reply(503, { code: "not_set_up" });
  if (merch) return await merchCheckout(admin, get, stripeKey, prefix, key, merch, uid, email);
  if (body.shopSync) return await shopSync(admin, get, prefix, key);
  if (body.shop) return await shopCheckout(admin, get, stripeKey, prefix, key, uid, email, own.data === true);
  const [t, bill, comp] = await Promise.all([get(prefix + "trips", trip), get("billing", key), key === "main" ? null : get("comps", key)]);
  if (!t || t.imported || t.virtual) return reply(404, { code: "no_trip" });
  if (planOf(key, bill, comp) !== "paid") return reply(body.quote ? 200 : 409, { code: "free_plan" });
  const q = await passQuote(admin, prefix, key, trip, t, bill);
  if (body.quote) {
    // Everyone's free (first trips, or made free by the owner): settle it once the trip's close, so their
    // free trips are used and nothing locks.
    const days = t.start ? (Date.parse(t.start + "T00:00:00+10:00") - Date.now()) / 864e5 : 99;
    if (q.amount === 0 && q.golfers.length && !bill?.passes?.[trip] && days <= 7) {
      const cur = (await get("billing", key)) || {};
      if (!cur.passes?.[trip]) {
        await admin.from("docs").upsert({ collection: "billing", id: key, data: { ...cur, plan: planOf(key, cur, comp), passes: { ...(cur.passes || {}), [trip]: { amount: 0, paidBy: "", ts: Date.now(), method: "free", ...passSplit(q) } } }, updated_at: new Date().toISOString() });
        await markUsed(admin, key, trip, q);
      }
    }
    return reply(200, { pp: q.pp, cap: q.cap, amount: q.amount, paying: q.paying, golfers: q.golfers.map((x) => ({ pid: x.pid, free: x.free })) });
  }
  if (bill?.passes?.[trip]) return reply(409, { code: "already_paid" });
  const golfers = q.paying.length;
  const amount = q.amount;
  if (!(amount >= 0.5)) return reply(409, { code: "too_small" });
  const cents = Math.round(amount * 100);
  const tname = String(t.name || "Trip").slice(0, 80);
  const compName = key === "main" ? "Manly Masters" : String(comp?.name || "").slice(0, 60);

  const meta = { prefix, trip, key, uid, amount: amount.toFixed(2) };
  const params = {
    mode: "payment",
    success_url: `${APP}?pass=ok`,
    cancel_url: `${APP}?pass=cancel`,
    client_reference_id: uid,
    customer_email: email || undefined,
    line_items: { 0: { quantity: 1, price_data: { currency: "aud", unit_amount: cents, product_data: { name: `Clubhouse trip pass: ${tname}`, description: `${golfers} paying golfer${golfers === 1 ? "" : "s"}${q.golfers.length > golfers ? ` (${q.golfers.length - golfers} free)` : ""}${compName ? ` · ${compName}` : ""}` } } } },
    metadata: meta,
    payment_intent_data: { description: `Clubhouse trip pass: ${tname}`, metadata: meta },
  };
  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${stripeKey}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: formEncode(params),
  });
  const s = await r.json().catch(() => ({}));
  if (!r.ok || !s.url) { console.error("stripe", r.status, s?.error?.message); return reply(502, { code: "stripe", detail: String(s?.error?.message || r.status).slice(0, 160) }); }
  return reply(200, { url: s.url, amount });
});

// Merch: { prefix, merch: "cap" | "shirt" } -> { url }. Only when the owner has switched that item and
// card payments on, before the closing date, for an item this golfer has picked and not yet paid.
// Everything is delivered to one person and handed out on the trip.
// The price comes from the comp's settings.
// deno-lint-ignore no-explicit-any
async function merchCheckout(admin: any, get: (c: string, id: string) => Promise<any>, stripeKey: string, prefix: string, key: string, item: string, uid: string, email: string) {
  const sw = await get("billing", "_merch");
  if (!sw?.pay || !sw?.[item]) return reply(409, { code: "merch_off" });
  const [cfg, mem, st] = await Promise.all([get(prefix + "config", "main"), get(prefix + "members", uid), get(prefix + "merch", "_settings")]);
  const pid = String(mem?.playerId || "");
  if (!TRIP.test(pid)) return reply(403, { code: "no_player" });
  const order = await get(prefix + "merch", pid);
  const o = order?.items?.[item];
  if (!o) return reply(409, { code: "no_order" });
  if (o.paid) return reply(409, { code: "already_paid" });
  const tripId = String(st?.tripId || cfg?.currentTripId || "");
  const t = TRIP.test(tripId) ? await get(prefix + "trips", tripId) : null;
  // Official merch closes on the deadline the owner set (end of that day, Sydney time).
  const cd = String(sw?.closeDate || "");
  if (/^\d{4}-\d{2}-\d{2}$/.test(cd) && Date.now() > new Date(cd + "T23:59:59+10:00").getTime()) return reply(409, { code: "closed" });
  void t;
  const pr = Number(sw?.prices?.[item] ?? cfg?.merchPrices?.[item]);
  const amount = Number.isFinite(pr) && pr >= 0 ? pr : MERCH_PRICE[item];
  if (!(amount >= 0.5)) return reply(409, { code: "too_small" });
  const mode = st?.mode?.[item] || (st?.colour?.[item] ? "tm" : "golfer");
  const colour = String((mode === "tm" ? st?.colour?.[item] : o.c) || "").slice(0, 30);
  const size = String(o.s || "").slice(0, 6);
  const compName = key === "main" ? "Manly Masters" : String((await get("comps", key))?.name || "").slice(0, 60);
  const what = `${compName ? compName + " " : ""}${MERCH_NAME[item]}`;
  // Everything goes to one person (the merch manager picks who, else the merch or trip manager) and is handed
  // out on the trip. When that person pays, Stripe collects their delivery address (Apple Pay fills it in).
  const roles = cfg?.roles || {};
  const deliverTo = String(st?.deliverTo || (roles.logistics || [])[0] || "");
  const ship = pid === deliverTo && !(await privGet(admin, key)).deliver;
  const meta = { kind: "merch", prefix, item, pid, uid, amount: amount.toFixed(2), deliver: ship ? "1" : "" };
  const params = {
    mode: "payment",
    success_url: `${APP}?merch=ok`,
    cancel_url: `${APP}?merch=cancel`,
    client_reference_id: uid,
    customer_email: email || undefined,
    shipping_address_collection: ship ? { allowed_countries: { 0: "AU", 1: "NZ" } } : undefined,
    line_items: { 0: { quantity: 1, price_data: { currency: "aud", unit_amount: Math.round(amount * 100), product_data: { name: what, description: [colour, size].filter(Boolean).join(", ") || undefined } } } },
    metadata: meta,
    payment_intent_data: { description: what, metadata: meta },
  };
  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${stripeKey}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: formEncode(params),
  });
  const s = await r.json().catch(() => ({}));
  if (!r.ok || !s.url) { console.error("stripe", r.status, s?.error?.message); return reply(502, { code: "stripe", detail: String(s?.error?.message || r.status).slice(0, 160) }); }
  return reply(200, { url: s.url, amount });
}

// Pro Shop: the trip manager (or an admin) pays The Clubhouse for the whole Clubhouse order in one go:
// { prefix, trip, shop: true } -> { url }. The order and prices are worked out here from the database.
// Stripe collects the delivery address (Apple Pay fills it in). The `stripe` function records the payment.
// deno-lint-ignore no-explicit-any
async function shopCheckout(admin: any, get: (c: string, id: string) => Promise<any>, stripeKey: string, prefix: string, key: string, uid: string, email: string, isOwner: boolean) {
  const o = await shopOrder(admin, prefix);
  const mem = await get(prefix + "members", uid);
  const pid = String(mem?.playerId || "");
  const roles = o.cfg?.roles || {};
  const allowed = isOwner || (pid && [...(roles.admin || []), ...(o.trip?.tm ? [o.trip.tm] : roles.logistics || [])].map(String).includes(pid));
  if (!allowed) return reply(403, { code: "not_tm" });
  if (!o.trip || !o.lines.length) return reply(409, { code: "no_order" });
  if (o.short.length) return reply(409, { code: "min_not_met", detail: o.short.join("; ").slice(0, 200) });
  const bill = await get("billing", key);
  const prev = bill?.shop?.[o.tripId];
  // Picks can change until the closing date, so a paid order can need a top-up for the difference.
  const paid = prev?.paidAt ? Number(prev.amount) || 0 : 0;
  const due = Math.round((o.total - paid) * 100) / 100;
  if (paid && due < 0.5) return reply(409, { code: "already_paid" });
  if (!(due >= 0.5)) return reply(409, { code: "too_small" });
  const compName = key === "main" ? "Manly Masters" : String((await get("comps", key))?.name || "").slice(0, 60);
  const tname = String(o.trip.name || "Trip").slice(0, 80);
  const meta = { kind: "shop", prefix, trip: o.tripId, uid, pid, amount: due.toFixed(2), topup: paid ? "1" : "", lines: o.lines.map((l) => `${l.k}:${l.n}`).join(",").slice(0, 400) };
  const line_items: Record<number, unknown> = {};
  if (paid) line_items[0] = { quantity: 1, price_data: { currency: "aud", unit_amount: Math.round(due * 100), product_data: { name: `${compName ? compName + " " : ""}Pro Shop order: balance`.slice(0, 120), description: `Order now ${"$"}${o.total.toFixed(2)}, already paid ${"$"}${paid.toFixed(2)}` } } };
  else o.lines.forEach((l, i) => { line_items[i] = { quantity: l.n, price_data: { currency: "aud", unit_amount: Math.round(l.price * 100), product_data: { name: `${compName ? compName + " " : ""}${l.name}`.slice(0, 120), description: Object.entries(l.detail).map(([d, n]) => `${n} × ${d}`).join(", ").slice(0, 300) || undefined } } }; });
  const params = {
    mode: "payment",
    success_url: `${APP}?merch=shopok`,
    cancel_url: `${APP}?merch=cancel`,
    client_reference_id: uid,
    customer_email: email || undefined,
    ...(paid && ((await privGet(admin, key)).shop?.[o.tripId]?.address || prev?.address) ? {} : { shipping_address_collection: { allowed_countries: { 0: "AU", 1: "NZ" } } }),
    line_items,
    metadata: meta,
    payment_intent_data: { description: `Clubhouse Pro Shop order: ${tname}`, metadata: meta },
  };
  const r = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: { Authorization: `Bearer ${stripeKey}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: formEncode(params),
  });
  const s = await r.json().catch(() => ({}));
  if (!r.ok || !s.url) { console.error("stripe", r.status, s?.error?.message); return reply(502, { code: "stripe", detail: String(s?.error?.message || r.status).slice(0, 160) }); }
  return reply(200, { url: s.url, amount: due });
}

// Pro Shop: after a paid order changes (picks can change until the closing date), refresh what The Clubhouse
// sees: the current lines and total. Anyone in the comp can ask; it only re-reads the database.
// deno-lint-ignore no-explicit-any
async function shopSync(admin: any, get: (c: string, id: string) => Promise<any>, prefix: string, key: string) {
  const o = await shopOrder(admin, prefix);
  const bill = await get("billing", key);
  const rec = bill?.shop?.[o.tripId];
  if (!rec?.paidAt) return reply(200, { skipped: true });
  const lines = o.lines.map((l) => ({ k: l.k, name: l.name, n: l.n, price: l.price, detail: l.detail }));
  if (rec.total === o.total && JSON.stringify(rec.lines) === JSON.stringify(lines)) return reply(200, { same: true });
  const data = { ...bill, shop: { ...(bill.shop || {}), [o.tripId]: { ...rec, lines, total: o.total, updatedAt: Date.now() } } };
  const { error } = await admin.from("docs").upsert({ collection: "billing", id: key, data, updated_at: new Date().toISOString() });
  if (error) return reply(500, { code: "save" });
  return reply(200, { ok: true, total: o.total });
}
