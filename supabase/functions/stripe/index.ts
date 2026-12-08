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

const APP = "https://wheatleys-space.github.io/Clubhouse/";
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
  const pass = { amount, paidBy, ts: Date.now(), method: "card", session: String(s.id || ""), by: uid || null, email: String(s.customer_details?.email || s.customer_email || "").slice(0, 120) || null };
  const data = { ...cur, plan: planOf(key, bill, comp), passes: { ...(cur.passes || {}), [trip]: pass } };
  const { error } = await admin.from("docs").upsert({ collection: "billing", id: key, data, updated_at: new Date().toISOString() });
  if (error) { console.error("billing", error.message); return reply(500, { code: "save" }); }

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
