// Supabase Edge Function: signin
// ------------------------------------------------------------------
// Public sign-ups are switched off, so nobody can make an account by
// themselves. The sign-in screen asks this function first:
//
//   { email }                         -> is this email approved?
//        { allowed: true }            (their account now exists; send a code)
//        { allowed: false, request: 'pending' | 'declined' | null }
//   { email, action: 'request', name, note }
//        -> records a request to join, which the owner approves in the app
//   { email, action: 'welcome' }      (owners only, signed in)
//        -> emails a newly approved person to say they're in. Uses Supabase's
//           "Invite user" email (Authentication > Emails), sent through the
//           project's own email sender. Only works before their first sign-in.
//
// Anyone can call this, so it reveals only whether an email is approved
// or waiting, and caps how many requests can be waiting at once.

import { adminClient, CORS, reply } from "../_shared/server.ts";
import { ownerUids, sendTo } from "../_shared/push.ts";
import { compAdminEmails, compAdminUids, sendEmail } from "../_shared/email.ts";

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;
const MAX_PENDING = 30;
const APP = "https://wheatleys-space.github.io/Clubhouse/";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });

  let body: { email?: string; action?: string; name?: string; note?: string } = {};
  try { body = await req.json(); } catch { /* bad body */ }
  const email = String(body.email || "").trim().toLowerCase();
  if (!EMAIL.test(email)) return reply(400, { code: "bad_email" });

  const admin = adminClient();

  if (body.action === "welcome") {
    // Only a signed-in owner can send it, and only to someone already approved.
    const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const { data: who } = token ? await admin.auth.getUser(token) : { data: { user: null } };
    const me = who?.user?.email?.toLowerCase();
    if (!me) return reply(401, { code: "signin" });
    const { data: owner } = await admin.from("allowed_users").select("email").eq("email", me).eq("is_owner", true).maybeSingle();
    // The main comp's admins can let people in too (step 18), so they can send the welcome email.
    if (!owner && !(await compAdminUids(admin, "")).includes(String(who?.user?.id || ""))) return reply(403, { code: "forbidden" });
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
    const { error: iErr } = await admin.from("access_requests").upsert({
      email, name, note: String(body.note || "").trim().slice(0, 200) || null,
      status: "pending", created_at: new Date().toISOString(), decided_at: null,
    });
    if (iErr) { console.error(iErr); return reply(500, { code: "unavailable" }); }
    // Let the comp admins know straight away (if they've turned notifications on); the owner if there are none.
    try {
      const admins = await compAdminUids(admin, "");
      await sendTo(admin, admins.length ? admins : await ownerUids(admin), { title: "The Clubhouse", body: `${name} wants to join. Approve them in Settings › Admin › Roles & members.`, url: "https://wheatleys-space.github.io/Clubhouse/", tag: `join:${email}` });
    } catch (e) { console.error("join push", e); }
    // And email the comp admin (the main comp's admin email, or its admins' own emails).
    try {
      const to = await compAdminEmails(admin, "");
      const note = String(body.note || "").trim().slice(0, 200);
      await sendEmail(to, `${name} wants to join The Clubhouse`,
        `${name} (${email}) has asked to join The Clubhouse.${note ? `\n\nTheir note: ${note}` : ""}\n\nApprove or decline them in the app: Settings › Admin › Roles & members.\nhttps://wheatleys-space.github.io/Clubhouse/\n\nThe Clubhouse`);
    } catch (e) { console.error("join email", e); }
    return reply(200, { allowed: false, request: "pending" });
  }

  // An "approved" request whose email was later removed counts as declined.
  const request = existing ? (existing.status === "pending" ? "pending" : "declined") : null;
  return reply(200, { allowed: false, request });
});
