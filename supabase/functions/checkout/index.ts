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
import { formEncode, passAmount, planOf } from "../_shared/stripe.ts";

const APP = "https://wheatleys-space.github.io/Clubhouse/";
const PREFIX = /^(c_[a-z0-9]{1,40}_)?$/;
const TRIP = /^[A-Za-z0-9_-]{1,80}$/;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const stripeKey = Deno.env.get("STRIPE_SECRET_KEY") || "";
  if (!stripeKey) return reply(503, { code: "not_set_up" });
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const anon = req.headers.get("apikey") || Deno.env.get("SUPABASE_ANON_KEY") || "";
  if (!token || !anon) return reply(401, { code: "signin" });

  let body: { prefix?: string; trip?: string } = {};
  try { body = await req.json(); } catch { /* bad body */ }
  const prefix = String(body.prefix || ""), trip = String(body.trip || "");
  if (!PREFIX.test(prefix) || !TRIP.test(trip)) return reply(400, { code: "bad_request" });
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
  const [t, bill, comp] = await Promise.all([get(prefix + "trips", trip), get("billing", key), key === "main" ? null : get("comps", key)]);
  if (!t || t.imported || t.virtual) return reply(404, { code: "no_trip" });
  if (planOf(key, bill, comp) !== "paid") return reply(409, { code: "free_plan" });
  if (bill?.passes?.[trip]) return reply(409, { code: "already_paid" });

  const ids: string[] = (Array.isArray(t.players) ? t.players : []).map(String).filter((p: string) => TRIP.test(p));
  const { data: pl } = ids.length ? await admin.from("docs").select("id").eq("collection", prefix + "players").in("id", ids) : { data: [] };
  const golfers = (pl || []).length;
  const amount = passAmount(bill, golfers);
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
    line_items: { 0: { quantity: 1, price_data: { currency: "aud", unit_amount: cents, product_data: { name: `Clubhouse trip pass: ${tname}`, description: `${golfers} golfer${golfers === 1 ? "" : "s"}${compName ? ` · ${compName}` : ""}` } } } },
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
