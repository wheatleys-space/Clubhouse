// Supabase Edge Function: signin
// ------------------------------------------------------------------
// Public sign-ups are switched off, so nobody can make an account by
// themselves. The sign-in screen asks this function first:
//
//   { email }                         -> is this email approved?
//        { allowed: true }            (their account now exists; send a code)
//        { allowed: false, request: 'pending' | 'declined' | null }
//   { email, action: 'request', name, note, comp?, intent? }
//        -> records a request to join. With a comp code (from an invite link,
//           ?join=<code>) it goes to that comp's admin, who approves it in the
//           app. If the comp has "let invited people straight in" on, they're
//           approved there and then. intent 'new' = wants to start their own comp.
//   { action: 'invite', comp }        -> the comp's name, for the invite screen
//   { email, action: 'welcome' }      (owners only, signed in)
//        -> emails a newly approved person to say they're in. Uses Supabase's
//           "Invite user" email (Authentication > Emails), sent through the
//           project's own email sender. Only works before their first sign-in.
//
// Anyone can call this, so it reveals only whether an email is approved
// or waiting, and caps how many requests can be waiting at once.

import { adminClient, CORS, reply } from "../_shared/server.ts";
import { claim, ownerUids, sendTo } from "../_shared/push.ts";
import { compAdminEmails, compAdminUids, ownerEmail, sendEmail, sendEmailWhy } from "../_shared/email.ts";

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const MAX_PENDING = 30;
const APP = "https://theclubhousegolfweekend.com/";
const CODE = /^[a-z0-9]{1,24}$/;
const WHERE = "Settings › Admin › Roles › Access";

type Admin = ReturnType<typeof adminClient>;
// The comp an invite link points at: its code, its name and its data prefix.
async function inviteComp(admin: Admin, raw: unknown) {
  const code = String(raw || "").trim().toLowerCase();
  if (!CODE.test(code)) return null;
  // A comp's current code (it can be reset, step 29). Comps whose code was never changed use their id.
  const { data: rows } = await admin.from("docs").select("id,data").eq("collection", "comps").or(`id.eq.${code},data->>code.eq.${code}`);
  const row = (rows || []).find((r: { id: string; data?: { code?: string } }) => String(r.data?.code || r.id) === code);
  if (!row && code === "main" && !(rows || []).length) return { code: "main", name: "Manly Masters", prefix: "", createdBy: "" };
  if (!row) return null;
  if (row.id === "main") return { code: "main", name: String(row.data?.name || "Manly Masters"), prefix: "", createdBy: "" };
  return { code: row.id, name: String(row.data?.name || "the comp"), prefix: `c_${row.id}_`, createdBy: String(row.data?.createdBy || "") };
}
async function compCfg(admin: Admin, prefix: string) {
  const { data: row } = await admin.from("docs").select("data").eq("collection", prefix + "config").eq("id", "main").maybeSingle();
  return row?.data || {};
}

// A sign-in problem goes in a private log the owner sees (Owner app › People), and the owners get one
// phone notification per email per hour, so nobody has to chase screenshots.
async function logIssue(admin: Admin, email: string, stage: string, detail: string) {
  try {
    const { error: iErr } = await admin.from("signin_issues").insert({ email, stage, detail: detail.slice(0, 400) });
    if (iErr) console.error("signin_issues insert", iErr.message);
    if (await claim(admin, `sigiss:${email}:${Math.floor(Date.now() / 3600e3)}`)) {
      await sendTo(admin, await ownerUids(admin), { title: "🔑 Sign-in problem", body: `Someone couldn't get a sign-in code (${stage}). See Owner › People › Sign-in problems.`, url: APP + "owner/", tag: `sigiss:${email}` });
    }
  } catch (e) { console.error("logIssue", e); }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });

  let body: { email?: string; action?: string; name?: string; note?: string; comp?: string; intent?: string } = {};
  try { body = await req.json(); } catch { /* bad body */ }
  const admin = adminClient();

  if (body.action === "invite") {
    const c = await inviteComp(admin, body.comp);
    return c ? reply(200, { name: c.name }) : reply(404, { code: "no_comp" });
  }
  const email = String(body.email || "").trim().toLowerCase();
  if (!EMAIL.test(email)) return reply(400, { code: "bad_email" });

  if (body.action === "welcome") {
    // Only a signed-in owner can send it, and only to someone already approved.
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: who } = token ? await admin.auth.getUser(token) : { data: { user: null } };
    const me = who?.user?.email?.toLowerCase();
    if (!me) return reply(401, { code: "signin" });
    const { data: owner } = await admin.from("allowed_users").select("email").eq("email", me).eq("is_owner", true).maybeSingle();
    // The main comp's admins can let people in too (step 18), so they can send the welcome email.
    // So can a comp's own admin (or creator), for people who asked to join that comp (step 27).
    const myId = String(who?.user?.id || "");
    let okay = !!owner || (await compAdminUids(admin, "")).includes(myId);
    if (!okay && body.comp) {
      const c = await inviteComp(admin, body.comp);
      const { data: rq } = await admin.from("access_requests").select("comp").eq("email", email).maybeSingle();
      okay = !!c && rq?.comp === c.code && (c.createdBy === myId || (await compAdminUids(admin, c.prefix)).includes(myId));
    }
    if (!okay) return reply(403, { code: "forbidden" });
    const { data: ok } = await admin.from("allowed_users").select("email").eq("email", email).maybeSingle();
    if (!ok) return reply(404, { code: "not_approved" });
    const { error: wErr } = await admin.auth.admin.inviteUserByEmail(email, { redirectTo: APP });
    if (wErr) {
      if (/already|exists|registered/i.test(wErr.message)) return reply(200, { sent: false, reason: "has_account" });
      console.error("welcome", wErr.message);
      return reply(200, { sent: false, reason: "email_failed" });
    }
    return reply(200, { sent: true });
  }

  const { data: allowed, error } = await admin.from("allowed_users").select("email").eq("email", email).maybeSingle();
  if (error) { console.error(error); return reply(500, { code: "unavailable" }); }

  if (allowed) {
    // Create the account if it doesn't exist yet. "Already registered" is fine.
    const { error: cErr } = await admin.auth.admin.createUser({ email, email_confirm: true });
    if (cErr && !/already|exists|registered/i.test(cErr.message)) {
      console.error("createUser", cErr.message);
      return reply(500, { code: "unavailable" });
    }
    // Someone sent the welcome (invite) email has an account that isn't confirmed
    // until they tap that email's link. Until then the sign-in code is refused
    // ("Signups not allowed"), so confirm them here: they're on the approved list.
    if (cErr) {
      const { data: link, error: lErr } = await admin.auth.admin.generateLink({ type: "magiclink", email });
      if (lErr) console.error("lookup", lErr.message);
      let u = link?.user;
      if (!u) {
        // Fall back to looking through the accounts (a few hundred at most).
        for (let page = 1; page <= 10 && !u; page++) {
          const { data: lst } = await admin.auth.admin.listUsers({ page, perPage: 200 });
          const users = lst?.users || [];
          u = users.find((x) => String(x.email || "").toLowerCase() === email);
          if (users.length < 200) break;
        }
      }
      if (u && !u.email_confirmed_at) {
        const { error: uErr } = await admin.auth.admin.updateUserById(u.id, { email_confirm: true });
        if (uErr) console.error("confirm", uErr.message);
      }
    }
    // Send the sign-in code ourselves, from the Clubhouse Gmail. Supabase's own email sender has tight
    // limits and was the usual reason a code never arrived. If Gmail isn't set up or fails, the app
    // falls back to asking Supabase to send it (sent: false).
    if (body.action === "problem") {
      if (!(await claim(admin, `sigrep:${email}:${Math.floor(Date.now() / 600e3)}`))) return reply(200, { ok: true });
      await logIssue(admin, email, String(body.note || "app").slice(0, 60), String(body.name || "").slice(0, 300));
      return reply(200, { ok: true });
    }
    if (body.action === "code") {
      const now = Date.now();
      // At most one code every 30 seconds, and 8 an hour, per email.
      if (!(await claim(admin, `otp:${email}:${Math.floor(now / 30000)}`))) return reply(200, { allowed: true, sent: false, wait: true });
      const { count } = await admin.from("push_sent").select("key", { count: "exact", head: true }).like("key", `otp:${email}:%`).gt("at", new Date(now - 3600e3).toISOString());
      if ((count || 0) > 8) return reply(200, { allowed: true, sent: false, wait: true });
      const { data: gl, error: gErr } = await admin.auth.admin.generateLink({ type: "magiclink", email });
      const otp = gl?.properties?.email_otp;
      if (gErr || !otp) { console.error("code", gErr?.message || "no code"); await logIssue(admin, email, "making the code", gErr?.message || "no code came back"); return reply(200, { allowed: true, sent: false }); }
      const res = await sendEmailWhy(email, `Your Clubhouse sign-in code: ${otp}`,
        `Your sign-in code for The Clubhouse is:\n\n    ${otp}\n\nType it into the app where it asks for your code. It works for the next hour, and only the newest code works.\n\nDidn't ask for this? You can ignore this email.\n\nNew to The Clubhouse? Watch the 1-minute video on how to sign in: ${APP}videos/01-sign-in.mp4\n\nThe Clubhouse`);
      if (!res.ok) await logIssue(admin, email, "emailing the code from Gmail", res.why || "unknown");
      return reply(200, { allowed: true, sent: res.ok });
    }
    return reply(200, { allowed: true });
  }

  const { data: existing } = await admin.from("access_requests").select("status").eq("email", email).maybeSingle();

  if (body.action === "request") {
    if (existing?.status === "declined") return reply(200, { allowed: false, request: "declined" });
    if (existing?.status === "pending") return reply(200, { allowed: false, request: "pending" });
    const name = String(body.name || "").trim().slice(0, 60);
    if (!name) return reply(400, { code: "need_name" });
    const { count } = await admin.from("access_requests").select("email", { count: "exact", head: true }).eq("status", "pending");
    if ((count || 0) >= MAX_PENDING) return reply(429, { code: "too_many_requests" });
    const comp = await inviteComp(admin, body.comp);
    const intent = body.intent === "new" ? "new" : "join";
    const note = String(body.note || "").trim().slice(0, 200);
    // The comp has "let invited people straight in" turned on: approve them now.
    const auto = !!comp && (await compCfg(admin, comp.prefix)).autoJoin === true;
    const { error: iErr } = await admin.from("access_requests").upsert({
      email, name, note: note || null, comp: comp?.code || null, intent,
      status: auto ? "approved" : "pending", created_at: new Date().toISOString(), decided_at: auto ? new Date().toISOString() : null,
    });
    if (iErr) { console.error(iErr); return reply(500, { code: "unavailable" }); }
    if (auto) {
      const { error: aErr } = await admin.from("allowed_users").upsert({ email, note: name }, { onConflict: "email", ignoreDuplicates: true });
      if (aErr) { console.error(aErr); return reply(500, { code: "unavailable" }); }
      const { error: cErr } = await admin.auth.admin.createUser({ email, email_confirm: true });
      if (cErr && !/already|exists|registered/i.test(cErr.message)) { console.error("createUser", cErr.message); return reply(500, { code: "unavailable" }); }
    }
    // Who hears about it: the invited comp's admins (or whoever made it). Someone wanting
    // their own comp, or a comp nobody runs yet, goes to the owners. Untagged requests go
    // to Manly Masters' admins, as before.
    const where = comp ? comp.name : "The Clubhouse";
    const what = auto ? `${name} has joined ${where} with your invite link.`
      : intent === "new" && !comp ? `${name} wants to start their own comp in The Clubhouse. Approve them in ${WHERE}.`
      : `${name} wants to join ${where}. Approve them in ${WHERE}.`;
    try {
      let to: string[] = [];
      if (comp) { to = await compAdminUids(admin, comp.prefix); if (comp.createdBy) to = [...new Set([...to, comp.createdBy])]; }
      else if (intent !== "new") to = await compAdminUids(admin, "");
      await sendTo(admin, to.length ? to : await ownerUids(admin), { title: "The Clubhouse", body: what, url: auto ? APP : APP + "?go=access", tag: `join:${email}` });
    } catch (e) { console.error("join push", e); }
    try {
      let to: string[] = [];
      if (comp) to = await compAdminEmails(admin, comp.prefix);
      else if (intent !== "new") to = await compAdminEmails(admin, "");
      if (!to.length && comp?.createdBy) {
        const { data } = await admin.auth.admin.getUserById(comp.createdBy);
        if (data?.user?.email) to = [data.user.email.toLowerCase()];
      }
      await sendEmail(to.length ? to : ownerEmail(), auto ? `${name} joined ${where}` : `${name} wants to join ${where}`,
        `${what.replace(/ Approve them in .*$/, "")} (${email})${note ? `\n\nTheir note: ${note}` : ""}\n\n${auto ? "They can sign in now." : `Approve or decline them in the app: ${WHERE}.`}\n${APP}\n\nThe Clubhouse`);
    } catch (e) { console.error("join email", e); }
    return reply(200, auto ? { allowed: true, joined: comp?.name } : { allowed: false, request: "pending", comp: comp?.name || null });
  }

  // An "approved" request whose email was later removed counts as declined.
  const request = existing ? (existing.status === "pending" ? "pending" : "declined") : null;
  return reply(200, { allowed: false, request });
});
