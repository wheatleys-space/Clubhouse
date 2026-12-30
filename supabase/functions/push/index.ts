// Supabase Edge Function: push
// ------------------------------------------------------------------
// Sends push notifications to phones that have turned them on.
//
//   { action: "key" }                      -> { publicKey }  (for subscribing)
//   { kind: "message", collection, id }    from the database when a chat message is added
//                                          (people's chat, roasts, rulings, handicap alerts)
//   { kind: "alerts", prefix, events[] }   from an open phone that spotted score alerts
//                                          (birdies, eagles, slow play...), signed in
//   { kind: "test" }                       a test notification to your own phones, signed in
//
// Everything is sent at most once (push_sent), never to the person who caused
// it, and only in the kinds each person has chosen. Test mode never pushes.

import { adminClient, CORS, reply } from "../_shared/server.ts";
import { claim, ownerUids, prefsFor, sendTo, vapidKeys } from "../_shared/push.ts";
import { compAdminEmails, compAdminUids, ownerEmail, sendEmail } from "../_shared/email.ts";

const APP = "https://theclubhousegolfweekend.com/";
// What people get unless they change it in the app.
const DEFAULTS: Record<string, boolean> = { todos: true, alerts: true, news: true, roasts: true, chat: false };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PREFIX = /^[a-z0-9_]{0,60}$/i;

// deno-lint-ignore no-explicit-any
type Admin = any;

// Logins linked to players in a comp: uid -> playerId. Golfers who've retired from Tour are left out,
// so they get no notifications at all.
async function members(admin: Admin, prefix: string): Promise<Record<string, string>> {
  const { data } = await admin.from("docs").select("id,data").eq("collection", prefix + "members");
  const { data: retired } = await admin.from("docs").select("id").eq("collection", prefix + "players").not("data->retired", "is", null);
  const gone = new Set((retired || []).map((r: { id: string }) => r.id));
  const out: Record<string, string> = {};
  for (const r of data || []) if (UUID.test(r.id) && r.data?.playerId && !gone.has(r.data.playerId)) out[r.id] = r.data.playerId;
  return out;
}
// deno-lint-ignore no-explicit-any
const wants = (p: any, kind: string) => (p?.push?.[kind] ?? DEFAULTS[kind]) !== false;

async function signedIn(admin: Admin, req: Request): Promise<string | null> {
  const jwt = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: u } = await admin.auth.getUser(jwt);
  const email = u?.user?.email?.toLowerCase();
  if (!email) return null;
  const { data: ok } = await admin.from("allowed_users").select("email").eq("email", email).maybeSingle();
  return ok ? u.user.id : null;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });
  const admin = adminClient();
  // deno-lint-ignore no-explicit-any
  let body: any = {};
  try { body = await req.json(); } catch { /* empty */ }

  if (body.action === "key") return reply(200, { publicKey: (await vapidKeys(admin)).publicKey });

  // ------------------------------------------------ a new chat message
  if (body.kind === "message") {
    const coll = String(body.collection || ""), id = String(body.id || "");
    if (!/messages$/.test(coll) || /(^|_)t_/.test(coll) || !PREFIX.test(coll.slice(0, -8))) return reply(400, { code: "bad_request" });
    const { data: row } = await admin.from("docs").select("data").eq("collection", coll).eq("id", id).maybeSingle();
    const m = row?.data;
    if (!m) return reply(404, { code: "not_found" });
    if (!(await claim(admin, `m:${coll}:${id}`))) return reply(200, { sent: 0, already: true });

    const prefix = coll.slice(0, -"messages".length);
    const kind = m.pid !== "claude" || !m.bot ? "chat" : m.ruling ? "news" : "roasts";
    const mem = await members(admin, prefix);
    const uids = Object.keys(mem).filter((u) => mem[u] !== m.pid); // not the author
    const prefs = await prefsFor(admin, uids);
    const to = uids.filter((u) => wants(prefs[u], kind));
    let title = "The Clubhouse";
    if (kind === "chat") {
      const { data: p } = await admin.from("docs").select("data").eq("collection", prefix + "players").eq("id", m.pid).maybeSingle();
      title = p?.data?.nick || p?.data?.name || "The Clubhouse";
    }
    const text = String(m.text || "").trim() || (m.img ? "📷 Photo" : "");
    if (!text) return reply(200, { sent: 0 });
    const sent = await sendTo(admin, to, { title, body: text, url: APP, tag: `${coll}:${id}` });
    return reply(200, { sent });
  }

  // ------------------------------- Claude spending passed another step
  // Sent by the database when a call's cost is recorded. Re-checked here, and sent once per step a month.
  if (body.kind === "spend") {
    const num = async (k: string) => { const { data } = await admin.from("app_settings").select("value").eq("key", k).maybeSingle(); const v = Number(data?.value); return data && Number.isFinite(v) ? v : null; };
    const step = (await num("claude_alert_step_usd")) ?? 5;
    if (!(step > 0)) return reply(200, { sent: 0 });
    const start = new Date(); start.setUTCDate(1); start.setUTCHours(0, 0, 0, 0);
    const { data: rows } = await admin.from("claude_calls").select("cost_usd,reserved_usd").gte("at", start.toISOString());
    // deno-lint-ignore no-explicit-any
    const total = (rows || []).reduce((a: number, r: any) => a + Number(r.cost_usd ?? r.reserved_usd ?? 0), 0);
    const level = Math.floor(total / step);
    if (level < 1) return reply(200, { sent: 0 });
    const month = start.toISOString().slice(0, 7);
    if (!(await claim(admin, `spend:${month}:${step}:${level}`))) return reply(200, { sent: 0, already: true });
    const cap = await num("claude_cap_usd");
    const passed = (level * step).toFixed(2).replace(/\.00$/, "");
    const text = `💳 Claude spending has passed US$${passed} this month: US$${total.toFixed(2)}${cap ? ` of the US$${cap} cap` : ""}. Details in More › Owners.`;
    const sent = await sendTo(admin, await ownerUids(admin), { title: "The Clubhouse", body: text, url: APP, tag: `spend:${month}` });
    await sendEmail(ownerEmail(), `Claude spending passed US$${passed} this month`, `${text}\n\n${APP}`);
    return reply(200, { sent });
  }

  // ------------------------------- a trip's Claude spending passed another step (to the owners, who pay the Claude bill)
  if (body.kind === "trip_spend") {
    const comp = String(body.comp ?? ""), trip = String(body.trip || "");
    if (!/^(c_[a-z0-9]{1,40}_)?$/.test(comp) || !/^[A-Za-z0-9_-]{1,60}$/.test(trip)) return reply(400, { code: "bad_request" });
    const { data: s } = await admin.from("app_settings").select("value").eq("key", "claude_trip_alert_usd").maybeSingle();
    const step = s ? Number(s.value) : 5;
    if (!(step > 0)) return reply(200, { sent: 0 });
    const { data: rows } = await admin.from("claude_calls").select("cost_usd,reserved_usd").eq("comp", comp).eq("trip", trip);
    // deno-lint-ignore no-explicit-any
    const total = (rows || []).reduce((a: number, r: any) => a + Number(r.cost_usd ?? r.reserved_usd ?? 0), 0);
    const level = Math.floor(total / step);
    if (level < 1) return reply(200, { sent: 0 });
    if (!(await claim(admin, `tripspend:${comp}:${trip}:${step}:${level}`))) return reply(200, { sent: 0, already: true });
    const { data: t } = await admin.from("docs").select("data").eq("collection", comp + "trips").eq("id", trip).maybeSingle();
    const { data: c } = await admin.from("docs").select("data").eq("collection", "comps").eq("id", comp ? comp.slice(2, -1) : "main").maybeSingle();
    const group = c?.data?.name || (comp ? "the comp" : "Manly Masters");
    const tname = t?.data?.name || "a trip";
    const passed = (level * step).toFixed(2).replace(/\.00$/, "");
    const text = `💳 Claude spending for ${tname} (${group}) has passed US$${passed}: US$${total.toFixed(2)} so far. Roasts, reports, scanning, course lookups and weather roasts all count.`;
    const sent = await sendTo(admin, await ownerUids(admin), { title: "The Clubhouse", body: text, url: APP, tag: `tripspend:${comp}:${trip}` });
    await sendEmail(ownerEmail(), `Claude spending for ${tname} passed US$${passed}`, `${text}\n\n${APP}`);
    return reply(200, { sent });
  }

  // ------------------------------- the estimated Claude balance is running low (to the owners)
  if (body.kind === "low_balance") {
    const { data: est } = await admin.rpc("claude_balance_est");
    const { data: lowRow } = await admin.from("app_settings").select("value").eq("key", "claude_low_balance_usd").maybeSingle();
    const { data: atRow } = await admin.from("app_settings").select("value").eq("key", "claude_balance_at").maybeSingle();
    const low = lowRow ? Number(lowRow.value) : 5;
    const left = Number(est);
    if (est == null || !(low > 0) || !(left < low)) return reply(200, { sent: 0 });
    if (!(await claim(admin, `lowbal:${atRow?.value || ""}:${low}`))) return reply(200, { sent: 0, already: true });
    const text = `💳 Claude credit is running low: about US$${Math.max(0, left).toFixed(2)} left by the Clubhouse's reckoning. Top up in the Claude Console, then update the balance in More › Owners.`;
    const sent = await sendTo(admin, await ownerUids(admin), { title: "The Clubhouse", body: text, url: APP, tag: "lowbal" });
    await sendEmail(ownerEmail(), "Claude credit is running low", `${text}\n\nhttps://platform.claude.com/settings/billing\n${APP}`);
    return reply(200, { sent });
  }

  // Everything below needs a signed-in, approved person.
  // ------------------------------------------- Social: tee time reminders, the evening before
  // Called every hour by the database (pg_cron). Only does anything between 6pm and 7pm Sydney time,
  // and each reminder is sent once. Planned rounds live in each golfer's private p_<uid>_plans.
  if (body.kind === "tees") {
    const parts = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false })
      .formatToParts(new Date()).map((x) => [x.type, x.value]));
    if (Number(parts.hour) !== 18 && !body.force) return reply(200, { sent: 0, notNow: true });
    const today = new Date(`${parts.year}-${parts.month}-${parts.day}T12:00:00Z`);
    const tmr = new Date(today.getTime() + 864e5).toISOString().slice(0, 10);
    const { data: rows } = await admin.from("docs").select("collection,id,data").like("collection", "p\\_%\\_plans").eq("data->>date", tmr);
    let sent = 0;
    for (const r of rows || []) {
      const m = /^p_([0-9a-f-]{36})_plans$/i.exec(r.collection);
      const x = r.data || {};
      if (!m || !x.place) continue;
      if (!(await claim(admin, `tee:${m[1]}:${r.id}:${tmr}`))) continue;
      const sim = x.kind === "sim", lesson = x.kind === "lesson";
      const when = x.tee ? " at " + String(x.tee).slice(0, 5) : "";
      const text = lesson ? `🏌️ Golf lesson tomorrow${when}: ${String(x.place).slice(0, 80)}.` :
        `${sim ? "🎮" : "⛳"} Golf tomorrow${when}: ${String(x.place).slice(0, 80)}.` + (sim ? "" : " Download the course map tonight on Start a round, so GPS works with no signal.");
      sent += await sendTo(admin, [m[1]], { title: "Social", body: text, url: APP + "personal/", tag: "tee-" + r.id });
    }
    return reply(200, { sent });
  }

  const uid = await signedIn(admin, req);
  if (!uid) return reply(401, { code: "unauthenticated" });

  // ------------------------------------------- Social: your own news, to your own phones
  // Personal bests, handicap moves, new club distances, an unfinished round. Each key is sent once.
  if (body.kind === "personal") {
    const events = (Array.isArray(body.events) ? body.events : []).slice(0, 10);
    let sent = 0;
    for (const e of events) {
      const key = String(e.key || "").slice(0, 150), text = String(e.text || "").slice(0, 300);
      if (!key || !text) continue;
      if (!(await claim(admin, `p:${uid}:${key}`))) continue;
      sent += await sendTo(admin, [uid], { title: "Social", body: text, url: APP + "personal/", tag: "p-" + key });
    }
    return reply(200, { sent });
  }

  // ---------------------------------------- score alerts from an open phone
  if (body.kind === "alerts") {
    const prefix = String(body.prefix || "");
    if (!PREFIX.test(prefix) || /(^|_)t_$/.test(prefix)) return reply(400, { code: "bad_request" });
    const events = (Array.isArray(body.events) ? body.events : []).slice(0, 20);
    const mem = await members(admin, prefix);
    const uids = Object.keys(mem);
    const prefs = await prefsFor(admin, uids);
    let sent = 0;
    for (const e of events) {
      const key = String(e.key || "").slice(0, 200), type = String(e.type || ""), text = String(e.text || "").slice(0, 300);
      if (!key || !text) continue;
      if (!(await claim(admin, `a:${prefix}:${key}`))) continue; // another phone already sent it
      const group: string[] = Array.isArray(e.group) ? e.group.map(String) : [];
      const only: string[] | null = Array.isArray(e.only) ? e.only.map(String) : null;
      const to = uids.filter((u) => {
        if (only) { // a heads-up for one group: just them, not the phone that spotted it
          const p = prefs[u] || {};
          if (u === uid || !only.includes(mem[u])) return false;
          if (type === "todo") return wants(p, "todos"); // "Your to-dos" setting
          return wants(p, "alerts") && (p.alerts || {})[type] !== false;
        }
        const p = prefs[u] || {}, me = mem[u], al = p.alerts || {};
        if (!wants(p, "alerts")) return false;
        if (!e.always && al[type] === false) return false;
        if (!e.always && al.ownGroup !== false && group.includes(me)) return false; // they're right there (slow play still goes to everyone)
        return true;
      });
      sent += await sendTo(admin, to, { title: "The Clubhouse", body: text, url: APP, tag: key });
    }
    return reply(200, { sent });
  }

  // ------------------------------------------- a new suggestion for the owners
  if (body.kind === "suggest") {
    const coll = String(body.collection || ""), id = String(body.id || "");
    if (!/suggestions$/.test(coll) || /(^|_)t_/.test(coll) || !PREFIX.test(coll.slice(0, -"suggestions".length))) return reply(400, { code: "bad_request" });
    const { data: row } = await admin.from("docs").select("data").eq("collection", coll).eq("id", id).maybeSingle();
    const x = row?.data;
    if (!x || !x.text) return reply(404, { code: "not_found" });
    if (!(await claim(admin, `sg:${coll}:${id}`))) return reply(200, { sent: 0, already: true });
    const prefix = coll.slice(0, -"suggestions".length);
    const { data: p } = await admin.from("docs").select("data").eq("collection", prefix + "players").eq("id", String(x.pid || "")).maybeSingle();
    const who = p?.data?.nick || p?.data?.name || "Someone";
    const bug = x.kind === "bug";
    const sent = await sendTo(admin, await ownerUids(admin), { title: bug ? "🐞 New bug report" : "💡 New suggestion", body: `${who}: ${String(x.text).slice(0, 250)}`, url: APP, tag: `sg:${id}` });
    await sendEmail(ownerEmail(), bug ? `🐞 New Clubhouse bug report from ${who}` : `💡 New Clubhouse suggestion from ${who}`, `${who} ${bug ? "reported a bug" : "suggested"}:\n\n${String(x.text).slice(0, 600)}\n\nReference: #${id.slice(0, 6)}. Mark it ${bug ? "Fixed" : "Done"} or Sorry, unable in the 19th Hole › ${bug ? "Bugs" : "Suggestions"}.\n${APP}`);
    return reply(200, { sent });
  }

  // ------------------------------- player links: a request (to the admins), approved or declined (to the person)
  // The server reads the link itself, so a phone can only trigger what's really there, once.
  if (body.kind === "link") {
    const prefix = String(body.prefix || ""), member = String(body.member || ""), ev = String(body.event || "");
    if (!PREFIX.test(prefix) || /(^|_)t_$/.test(prefix) || !/^[0-9a-f-]{36}$/i.test(member)) return reply(400, { code: "bad_request" });
    const { data: row } = await admin.from("docs").select("data").eq("collection", prefix + "members").eq("id", member).maybeSingle();
    const m = row?.data || {};
    const nameOf = async (pid: string) => {
      const { data: p } = await admin.from("docs").select("data").eq("collection", prefix + "players").eq("id", pid).maybeSingle();
      return p?.data?.name || p?.data?.nick || "a player";
    };
    if (ev === "request") {
      if (member !== uid || !m.want) return reply(200, { sent: 0 });
      if (!(await claim(admin, `lnk:${prefix}:${member}:${m.want}:${m.wantTs || ""}`))) return reply(200, { sent: 0, already: true });
      const who = String(m.email || "Someone").slice(0, 120);
      let to = await compAdminUids(admin, prefix);
      if (!to.length) to = await ownerUids(admin);
      const sent = await sendTo(admin, to.filter((u) => u !== member), { title: "🔗 Link request", body: `${who} has asked to be linked to ${await nameOf(String(m.want))}. Tap to review in Settings › Admin › Roles.`, url: APP, tag: `lnk:${member}` });
      return reply(200, { sent });
    }
    if (ev === "approved") {
      if (!m.playerId || m.want || m.by !== "admin") return reply(200, { sent: 0 });
      if (!(await claim(admin, `lnkok:${prefix}:${member}:${m.playerId}:${m.ts || ""}`))) return reply(200, { sent: 0, already: true });
      const sent = await sendTo(admin, [member], { title: "✅ You're linked", body: `You're linked to ${await nameOf(String(m.playerId))}. Your roles and bets now follow you.`, url: APP, tag: `lnk:${member}` });
      return reply(200, { sent });
    }
    if (ev === "declined") {
      if (!m.declined || m.want) return reply(200, { sent: 0 });
      if (!(await claim(admin, `lnkno:${prefix}:${member}:${m.declined}:${m.declinedTs || ""}`))) return reply(200, { sent: 0, already: true });
      const sent = await sendTo(admin, [member], { title: "The Clubhouse", body: `Your request to be linked to ${await nameOf(String(m.declined))} was declined. Check with an admin, then pick yourself again.`, url: APP, tag: `lnk:${member}` });
      return reply(200, { sent });
    }
    return reply(400, { code: "bad_request" });
  }

  // Trip passes: the organiser says they've paid (to the owners), and an owner marks it paid (to the organiser).
  if (body.kind === "pass") {
    const prefix = String(body.prefix || ""), trip = String(body.trip || ""), ev = String(body.event || "");
    if (!PREFIX.test(prefix) || /(^|_)t_$/.test(prefix) || !/^[A-Za-z0-9_-]{1,80}$/.test(trip)) return reply(400, { code: "bad_request" });
    const { data: row } = await admin.from("docs").select("data").eq("collection", prefix + "trips").eq("id", trip).maybeSingle();
    const t = row?.data || {}, c = t.passClaim || {};
    const key = prefix ? prefix.slice(2, -1) : "main";
    if (ev === "claim") {
      if (c.uid !== uid) return reply(200, { sent: 0 });
      if (!(await claim(admin, `pass:${prefix}:${trip}:${c.ts || ""}`))) return reply(200, { sent: 0, already: true });
      const sent = await sendTo(admin, (await ownerUids(admin)).filter((u) => u !== uid), { title: "🎟️ Trip pass paid", body: `${String(c.name || "The organiser").slice(0, 80)} says they've paid ${String(c.amount || "")} for ${String(t.name || "a trip").slice(0, 80)}. Check your bank, then mark it paid in More › Owners › Charges.`, url: APP, tag: `pass:${trip}` });
      return reply(200, { sent });
    }
    if (ev === "paid") {
      const { data: b } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", key).maybeSingle();
      const p = b?.data?.passes?.[trip];
      if (!p || !c.uid) return reply(200, { sent: 0 });
      if (!(await claim(admin, `passok:${prefix}:${trip}:${p.ts || ""}`))) return reply(200, { sent: 0, already: true });
      const sent = await sendTo(admin, [c.uid], { title: "✅ Trip pass confirmed", body: `${String(t.name || "Your trip").slice(0, 80)} is unlocked: live scoring, betting and the Calcutta are all go.`, url: APP, tag: `pass:${trip}` });
      return reply(200, { sent });
    }
    return reply(400, { code: "bad_request" });
  }

  // ------------------------------- the owner switched a merch item on (to every comp's admins, trip managers and merch managers)
  if (body.kind === "merch") {
    const item = String(body.item || "");
    const NAMES: Record<string, string> = { cap: "Caps", shirt: "Golf polos", stubby: "Stubby holders", towel: "Golf towels", jug: "The champion's jug", jacket: "The green jacket" };
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(item)) return reply(400, { code: "bad_request" });
    if (!(await ownerUids(admin)).includes(uid)) return reply(403, { code: "owner_only" });
    const { data: b } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", "_merch").maybeSingle();
    const sw = b?.data || {};
    // deno-lint-ignore no-explicit-any
    const ex = (Array.isArray(sw.extra) ? sw.extra : []).find((x: any) => x && x.k === item);
    if (ex) NAMES[item] = String(ex.nm || "A new product").slice(0, 40);
    if (!NAMES[item]) return reply(400, { code: "bad_request" });
    if (!(ex ? ex.on : sw[item])) return reply(200, { sent: 0 });
    if (!(await claim(admin, `merchon:${item}:${sw.at?.[item] || ""}`))) return reply(200, { sent: 0, already: true });
    const { data: comps } = await admin.from("docs").select("id").eq("collection", "comps");
    const prefixes = ["", ...(comps || []).map((c: { id: string }) => `c_${c.id}_`).filter((p: string) => PREFIX.test(p))];
    const to = new Set<string>();
    for (const prefix of prefixes) {
      const { data: c } = await admin.from("docs").select("data").eq("collection", prefix + "config").eq("id", "main").maybeSingle();
      const roles = c?.data?.roles || {};
      const want = new Set<string>([...(roles.admin || []), ...(roles.logistics || [])].map(String));
      if (!want.size) continue;
      const mem = await members(admin, prefix);
      for (const [u, pid] of Object.entries(mem)) if (want.has(pid) && u !== uid) to.add(u);
    }
    const sent = await sendTo(admin, [...to], { title: "👕 New in the Pro Shop", body: `${NAMES[item]} can now come from The Clubhouse. Pick it for your trip in Settings › Trip manager › Pro Shop.`, url: APP, tag: `merchon:${item}` });
    return reply(200, { sent });
  }

  // ------------------------------- the owner moved a Pro Shop order along (to that comp's admins and trip managers)
  if (body.kind === "shop") {
    const key = String(body.key || ""), trip = String(body.trip || "");
    if (!/^[a-z0-9]{1,40}$/.test(key) || !/^[A-Za-z0-9_-]{1,80}$/.test(trip)) return reply(400, { code: "bad_request" });
    if (!(await ownerUids(admin)).includes(uid)) return reply(403, { code: "owner_only" });
    const prefix = key === "main" ? "" : `c_${key}_`;
    if (!PREFIX.test(prefix)) return reply(400, { code: "bad_request" });
    const { data: b } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", key).maybeSingle();
    const o = b?.data?.shop?.[trip];
    const LABEL: Record<string, string> = { ordered: "📦 Ordered from the supplier", shipped: "🚚 On its way", delivered: "✅ Delivered" };
    if (!o || !LABEL[o.status]) return reply(200, { sent: 0 });
    if (!(await claim(admin, `shop:${key}:${trip}:${o.status}`))) return reply(200, { sent: 0, already: true });
    const { data: c } = await admin.from("docs").select("data").eq("collection", prefix + "config").eq("id", "main").maybeSingle();
    const roles = c?.data?.roles || {};
    const { data: tr } = await admin.from("docs").select("data").eq("collection", prefix + "trips").eq("id", trip).maybeSingle();
    const tm = tr?.data?.tm ? [String(tr.data.tm)] : (roles.logistics || []);
    const want = new Set<string>([...(roles.admin || []), ...tm].map(String));
    const mem = await members(admin, prefix);
    const to = Object.entries(mem).filter(([u, p]) => want.has(p) && u !== uid).map(([u]) => u);
    const body2 = o.status === "shipped" ? `Your Clubhouse order${o.tripName ? ` for ${String(o.tripName).slice(0, 80)}` : ""} is on its way${o.note ? `: ${String(o.note).slice(0, 120)}` : "."}` : o.status === "delivered" ? `Your Clubhouse order${o.tripName ? ` for ${String(o.tripName).slice(0, 80)}` : ""} has been delivered. Time to hand it out.` : `The Clubhouse has ordered your kit${o.tripName ? ` for ${String(o.tripName).slice(0, 80)}` : ""}${o.note ? `: ${String(o.note).slice(0, 120)}` : "."}`;
    const sent = await sendTo(admin, to, { title: `Pro Shop: ${LABEL[o.status]}`, body: body2, url: APP, tag: `shop:${key}:${trip}` });
    return reply(200, { sent });
  }

  // ------------------------------- someone left feedback (to the owners)
  if (body.kind === "feedback") {
    const id = String(body.id || "");
    if (!/^[A-Za-z0-9_-]{1,160}$/.test(id) || !id.startsWith(uid + "_")) return reply(400, { code: "bad_request" });
    const { data: row } = await admin.from("docs").select("data").eq("collection", "feedback").eq("id", id).maybeSingle();
    const f = row?.data;
    if (!f || f.skipped) return reply(200, { sent: 0 });
    if (!(await claim(admin, `fb:${id}:${f.ts || ""}`))) return reply(200, { sent: 0, already: true });
    const who = String(f.name || "Someone").slice(0, 60), where = [f.compName, f.tripName].filter(Boolean).map((x: unknown) => String(x).slice(0, 60)).join(", ");
    const stars = Number(f.stars) > 0 ? " " + "⭐".repeat(Math.min(5, Number(f.stars))) : "";
    const gist = String(f.better || f.worked || f.hard || "").slice(0, 120);
    const sent = await sendTo(admin, (await ownerUids(admin)).filter((u) => u !== uid), { title: `💬 Feedback from ${who}${stars}`, body: `${where ? where + ": " : ""}${gist || "Have a look in More › Owners › Feedback."}`, url: APP, tag: `fb:${id}` });
    return reply(200, { sent });
  }

  if (body.kind === "test") {
    const sent = await sendTo(admin, [uid], { title: "The Clubhouse", body: "Notifications are working. Now go and make a birdie.", url: APP, tag: "test" });
    return reply(200, { sent });
  }

  return reply(400, { code: "bad_request" });
});
