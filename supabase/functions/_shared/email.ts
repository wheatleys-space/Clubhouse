// Email from the Clubhouse, sent through the owner's Gmail account.
// ------------------------------------------------------------------
// Needs two Supabase secrets (Edge Functions > Secrets). Without them nothing is sent
// and nothing breaks:
//   GMAIL_USER          the Gmail address that sends (and receives the owner emails),
//                       e.g. owner@example.com
//   GMAIL_APP_PASSWORD  a Google "app password" for that account (needs 2-Step Verification)
//
// Two kinds of email:
//   * owner emails (suggestions, Claude spending, general app admin) go to GMAIL_USER
//     (or OWNER_EMAIL if set);
//   * comp admin emails (people asking to join) go to the comp's admin email, set in
//     Settings > Admin > Email & logo, or else to each of the comp's admins' own login emails.

import nodemailer from "npm:nodemailer@6.9.16";

// deno-lint-ignore no-explicit-any
type Admin = any;

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

export function ownerEmail(): string {
  return String(Deno.env.get("OWNER_EMAIL") || Deno.env.get("GMAIL_USER") || "").trim().toLowerCase();
}

export async function sendEmail(to: string | string[], subject: string, text: string): Promise<boolean> {
  return (await sendEmailWhy(to, subject, text)).ok;
}
// The same, but says why it didn't send (for the sign-in problems log).
export async function sendEmailWhy(to: string | string[], subject: string, text: string): Promise<{ ok: boolean; why?: string }> {
  const user = Deno.env.get("GMAIL_USER"), pass = Deno.env.get("GMAIL_APP_PASSWORD");
  const list = [...new Set((Array.isArray(to) ? to : [to]).map((s) => String(s || "").trim().toLowerCase()).filter((s) => EMAIL.test(s)))];
  if (!user || !pass) return { ok: false, why: "Gmail isn't set up on the server" };
  if (!list.length) return { ok: false, why: "no valid address" };
  try {
    // Time limits, so a stuck connection gives up (and says so) instead of the whole function timing out.
    const t = nodemailer.createTransport({ host: "smtp.gmail.com", port: 465, secure: true, auth: { user, pass: pass.replace(/\s+/g, "") }, connectionTimeout: 8000, greetingTimeout: 8000, socketTimeout: 12000 });
    const send = t.sendMail({ from: `"The Clubhouse" <${user}>`, to: list.join(", "), subject: subject.slice(0, 150), text });
    await Promise.race([send, new Promise((_, rej) => setTimeout(() => rej(new Error("Gmail didn't answer within 20 seconds")), 20000))]);
    return { ok: true };
  } catch (e) {
    console.error("email failed", e);
    return { ok: false, why: String((e as Error)?.message || e).slice(0, 300) };
  }
}

async function compConfig(admin: Admin, prefix: string) {
  const { data: row } = await admin.from("docs").select("data").eq("collection", prefix + "config").eq("id", "main").maybeSingle();
  return row?.data || {};
}

// The logins of a comp's admins (the players holding the Admin role who have linked a login).
export async function compAdminUids(admin: Admin, prefix: string): Promise<string[]> {
  const c = await compConfig(admin, prefix);
  const pids: string[] = Array.isArray(c.roles?.admin) ? c.roles.admin.map(String) : [];
  if (!pids.length) return [];
  const { data: mem } = await admin.from("docs").select("id,data").eq("collection", prefix + "members");
  return (mem || []).filter((m: { data?: { playerId?: string } }) => pids.includes(String(m.data?.playerId || ""))).map((m: { id: string }) => m.id);
}

// Where a comp's admin emails go: the email set in its settings, or else its admins' own login emails.
export async function compAdminEmails(admin: Admin, prefix: string): Promise<string[]> {
  const c = await compConfig(admin, prefix);
  const custom = String(c.adminEmail || "").trim().toLowerCase();
  if (c.adminEmailUse === "custom" && EMAIL.test(custom)) return [custom];
  const uids = await compAdminUids(admin, prefix);
  const out: string[] = [];
  for (const u of uids) {
    try {
      const { data } = await admin.auth.admin.getUserById(u);
      const e = data?.user?.email?.toLowerCase();
      if (e && EMAIL.test(e)) out.push(e);
    } catch { /* not a login */ }
  }
  return [...new Set(out)];
}
