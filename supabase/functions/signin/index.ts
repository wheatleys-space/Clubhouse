// Supabase Edge Function: signin
// ------------------------------------------------------------------
// Public sign-ups are switched off, so nobody can make an account by
// themselves. Before the app emails a sign-in code, it asks this
// function. If the email is on the approved list (allowed_users), this
// makes sure the person has an account; otherwise it says no.

import { adminClient, CORS, reply } from "../_shared/server.ts";

const EMAIL = /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return reply(405, { code: "method" });

  let email = "";
  try { email = String((await req.json()).email || "").trim().toLowerCase(); } catch { /* bad body */ }
  if (!EMAIL.test(email)) return reply(400, { code: "bad_email" });

  const admin = adminClient();
  const { data: allowed, error } = await admin.from("allowed_users").select("email").eq("email", email).maybeSingle();
  if (error) { console.error(error); return reply(500, { code: "unavailable" }); }
  if (!allowed) return reply(200, { allowed: false });

  // Create the account if it doesn't exist yet. "Already registered" is fine.
  const { error: cErr } = await admin.auth.admin.createUser({ email, email_confirm: true });
  if (cErr && !/already|exists|registered/i.test(cErr.message)) {
    console.error("createUser", cErr.message);
    return reply(500, { code: "unavailable" });
  }
  return reply(200, { allowed: true });
});
