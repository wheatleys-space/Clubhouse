// Supabase Edge Function: stripe (webhook)
// ------------------------------------------------------------------
// Stripe calls this when a trip pass payment goes through. The signature is checked with the
// webhook signing secret, then the pass is marked paid in billing, the same as an owner would.
// The app then adds it to the trip's expenses as paid by whoever paid.
//
// Endpoint for Stripe: https://<project>.supabase.co/functions/v1/stripe
// Event: checkout.session.completed (and checkout.session.async_payment_succeeded)
// Secret needed (Supabase › Edge Functions › Secrets): STRIPE_WEBHOOK_SECRET (whsec_...).

import { adminClient, reply } from "../_shared/server.ts";
import { claim, ownerUids, sendTo } from "../_shared/push.ts";
import { verifyStripe, planOf } from "../_shared/stripe.ts";
import { shopOrder } from "../_shared/shop.ts";
import { markUsed, passQuote, passSplit } from "../_shared/pass.ts";

const APP = "https://theclubhousegolfweekend.com/";
const PREFIX = /^(c_[a-z0-9]{1,40}_)?$/;
const TRIP = /^[A-Za-z0-9_-]{1,80}$/;

Deno.serve(async (req) => {
  if (req.method !== "POST") return reply(405, { code: "method" });
  const raw = await req.text();
  const ok = await verifyStripe(req.headers.get("Stripe-Signature") || "", raw, Deno.env.get("STRIPE_WEBHOOK_SECRET") || "");
  if (!ok) return reply(400, { code: "bad_signature" });

  // deno-lint-ignore no-explicit-any
  let ev: any = {};
  try { ev = JSON.parse(raw); } catch { return reply(400, { code: "bad_body" }); }
  if (ev.type !== "checkout.session.completed" && ev.type !== "checkout.session.async_payment_succeeded") return reply(200, { ignored: ev.type });
  const s = ev.data?.object || {};
  if (s.payment_status !== "paid") return reply(200, { waiting: true });
  const m = s.metadata || {};
  if (m.kind === "merch") return await merchPaid(s, m);
  if (m.kind === "shop") return await shopPaid(s, m);
  const prefix = String(m.prefix || ""), trip = String(m.trip || ""), uid = String(m.uid || "");
  if (!PREFIX.test(prefix) || !TRIP.test(trip)) return reply(200, { ignored: "not a trip pass" });
  const key = prefix ? prefix.slice(2, -1) : "main";
  const amount = Math.round(Number(s.amount_total || 0)) / 100;

  const admin = adminClient();
  const get = async (collection: string, id: string) => (await admin.from("docs").select("data").eq("collection", collection).eq("id", id).maybeSingle()).data?.data || null;
  const [bill, comp, t, mem] = await Promise.all([get("billing", key), key === "main" ? null : get("comps", key), get(prefix + "trips", trip), uid ? get(prefix + "members", uid) : null]);
  const cur = bill || {};
  if (cur.passes?.[trip]?.session === s.id) return reply(200, { already: true });

  // Whoever paid is the expense's payer, if they're linked to a golfer on this trip.
  const players: string[] = Array.isArray(t?.players) ? t.players.map(String) : [];
  const paidBy = mem?.playerId && players.includes(String(mem.playerId)) ? String(mem.playerId) : "";
  const q = await passQuote(admin, prefix, key, trip, t, bill);
  const pass = { amount, paidBy, ts: Date.now(), method: "card", session: String(s.id || ""), by: uid || null, email: String(s.customer_details?.email || s.customer_email || "").slice(0, 120) || null, ...passSplit(q) };
  const data = { ...cur, plan: planOf(key, bill, comp), passes: { ...(cur.passes || {}), [trip]: pass } };
  const { error } = await admin.from("docs").upsert({ collection: "billing", id: key, data, updated_at: new Date().toISOString() });
  if (error) { console.error("billing", error.message); return reply(500, { code: "save" }); }
  try { await markUsed(admin, key, trip, q); } catch (e) { console.error("used", (e as Error).message); }

  // Tell the payer and the owners (once).
  try {
    if (await claim(admin, `stripe:${s.id}`)) {
      const tname = String(t?.name || "Your trip").slice(0, 80);
      if (uid) await sendTo(admin, [uid], { title: "✅ Trip pass paid", body: `${tname} is unlocked: live scoring, betting and the Calcutta are all go.`, url: APP, tag: `pass:${trip}` });
      await sendTo(admin, (await ownerUids(admin)).filter((u) => u !== uid), { title: "💳 Trip pass paid by card", body: `$${amount.toFixed(2)} for ${tname}${key === "main" ? "" : ` (${String(comp?.name || key).slice(0, 60)})`}.`, url: APP, tag: `pass:${trip}` });
    }
  } catch (e) { console.error("push", (e as Error).message); }
  return reply(200, { ok: true });
});

// A merch payment: mark the item paid on the golfer's order, with the delivery address Stripe collected.
// deno-lint-ignore no-explicit-any
async function merchPaid(s: any, m: any) {
  const prefix = String(m.prefix || ""), item = String(m.item || ""), pid = String(m.pid || ""), uid = String(m.uid || "");
  if (!PREFIX.test(prefix) || !["cap", "shirt"].includes(item) || !TRIP.test(pid)) return reply(200, { ignored: "bad merch" });
  const admin = adminClient();
  const { data: row } = await admin.from("docs").select("data").eq("collection", prefix + "merch").eq("id", pid).maybeSingle();
  const cur = row?.data || { pid, items: {} };
  const it = cur.items?.[item] || {};
  if (it.paid?.session === s.id) return reply(200, { already: true });
  const ship = s.collected_information?.shipping_details || s.shipping_details || {};
  const a = ship.address || {};
  const address = [ship.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(" "), a.country].filter(Boolean).map((x: unknown) => String(x).slice(0, 80)).join(", ");
  const amount = Math.round(Number(s.amount_total || 0)) / 100;
  const paid = { amount, session: String(s.id || ""), ts: Date.now(), method: "card", address: address || null, email: String(s.customer_details?.email || "").slice(0, 120) || null };
  const data = { ...cur, pid, items: { ...(cur.items || {}), [item]: { ...it, paid } }, ts: Date.now() };
  const { error } = await admin.from("docs").upsert({ collection: prefix + "merch", id: pid, data, updated_at: new Date().toISOString() });
  if (error) { console.error("merch", error.message); return reply(500, { code: "save" }); }
  // The person everything is delivered to: keep their address for the merch manager and the owner.
  if (m.deliver === "1" && address) {
    const { data: sr } = await admin.from("docs").select("data").eq("collection", prefix + "merch").eq("id", "_settings").maybeSingle();
    const st = sr?.data || {};
    if (!st.deliverAddr) await admin.from("docs").upsert({ collection: prefix + "merch", id: "_settings", data: { ...st, deliverAddr: address, ts: Date.now() }, updated_at: new Date().toISOString() });
  }
  try {
    if (await claim(admin, `stripe:${s.id}`)) {
      const name = item === "cap" ? "cap" : "golf polo";
      if (uid) await sendTo(admin, [uid], { title: "✅ Merch paid", body: `Thanks! Your ${name} is ordered.`, url: APP, tag: `merch:${pid}:${item}` });
      await sendTo(admin, (await ownerUids(admin)).filter((u) => u !== uid), { title: "🛍️ Merch paid by card", body: `$${amount.toFixed(2)} for a ${name}.`, url: APP, tag: `merch:${pid}:${item}` });
    }
  } catch (e) { console.error("push", (e as Error).message); }
  return reply(200, { ok: true });
}

// A Pro Shop order paid to The Clubhouse by the trip manager: record it on the comp's billing doc (which only the
// owner can change, and everyone in the comp can read), with what was ordered and where to send it. Tell the owners.
// deno-lint-ignore no-explicit-any
async function shopPaid(s: any, m: any) {
  const prefix = String(m.prefix || ""), trip = String(m.trip || ""), uid = String(m.uid || ""), pid = String(m.pid || "");
  if (!PREFIX.test(prefix) || !TRIP.test(trip)) return reply(200, { ignored: "bad shop" });
  const key = prefix ? prefix.slice(2, -1) : "main";
  const admin = adminClient();
  const get = async (collection: string, id: string) => (await admin.from("docs").select("data").eq("collection", collection).eq("id", id).maybeSingle()).data?.data || null;
  const [bill, comp] = await Promise.all([get("billing", key), key === "main" ? null : get("comps", key)]);
  const cur = bill || {};
  const prev = cur.shop?.[trip];
  if (prev?.session === s.id || (prev?.sessions || []).includes(s.id)) return reply(200, { already: true });
  const o = await shopOrder(admin, prefix);
  const ship = s.collected_information?.shipping_details || s.shipping_details || {};
  const a = ship.address || {};
  const address = [ship.name, a.line1, a.line2, [a.city, a.state, a.postal_code].filter(Boolean).join(" "), a.country].filter(Boolean).map((x: unknown) => String(x).slice(0, 80)).join(", ");
  const amount = Math.round(Number(s.amount_total || 0)) / 100;
  const player = TRIP.test(pid) ? await get(prefix + "players", pid) : null;
  const compName = key === "main" ? "Manly Masters" : String(comp?.name || key).slice(0, 60);
  const tripName = String(o.trip?.name || "").slice(0, 80);
  const lines = (o.trip && trip === o.tripId ? o.lines : []).map((l) => ({ k: l.k, name: l.name, n: l.n, price: l.price, detail: l.detail }));
  const topup = !!prev?.paidAt;
  const rec = topup ? {
    ...prev, amount: Math.round(((Number(prev.amount) || 0) + amount) * 100) / 100, session: String(s.id || ""),
    sessions: [...(prev.sessions || [prev.session]).filter(Boolean), String(s.id || "")].slice(-20),
    address: address || prev.address || null, lines, total: o.total, updatedAt: Date.now(),
    log: [...(prev.log || []), { status: "topup", ts: Date.now(), amount }],
  } : {
    status: "paid", paidAt: Date.now(), amount, total: o.total, session: String(s.id || ""), uid: uid || null, pid: pid || null,
    payer: String(player?.name || "").slice(0, 80) || null, email: String(s.customer_details?.email || "").slice(0, 120) || null,
    address: address || null, phone: String(s.customer_details?.phone || "").slice(0, 40) || null,
    compName, tripName, tripStart: String(o.trip?.start || "") || null,
    lines,
    log: [{ status: "paid", ts: Date.now() }],
  };
  const data = { ...cur, plan: planOf(key, bill, comp), shop: { ...(cur.shop || {}), [trip]: rec } };
  const { error } = await admin.from("docs").upsert({ collection: "billing", id: key, data, updated_at: new Date().toISOString() });
  if (error) { console.error("shop", error.message); return reply(500, { code: "save" }); }
  try {
    if (await claim(admin, `stripe:${s.id}`)) {
      const what = rec.lines.map((l) => `${l.n} × ${l.name.toLowerCase()}`).join(", ");
      if (topup) {
        await sendTo(admin, (await ownerUids(admin)).filter((u) => u !== uid), { title: "🛒 Pro Shop order topped up", body: `$${amount.toFixed(2)} more from ${compName}${tripName ? ` (${tripName})` : ""}: the order is now ${what || "updated"}. Settings › Owners › Pro Shop.`.slice(0, 230), url: APP, tag: `shop:${key}:${trip}` });
        return reply(200, { ok: true });
      }
      if (uid) await sendTo(admin, [uid], { title: "✅ Pro Shop order paid", body: `Thanks! The Clubhouse has your order for ${tripName || "the trip"}. We'll let you know as it moves along.`, url: APP, tag: `shop:${key}:${trip}` });
      await sendTo(admin, (await ownerUids(admin)).filter((u) => u !== uid), { title: "🛒 New Pro Shop order", body: `$${amount.toFixed(2)} from ${compName}${tripName ? ` (${tripName})` : ""}${what ? `: ${what}` : ""}. Settings › Owners › Pro Shop.`.slice(0, 230), url: APP, tag: `shop:${key}:${trip}` });
    }
  } catch (e) { console.error("push", (e as Error).message); }
  return reply(200, { ok: true });
}
