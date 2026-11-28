// Shared helpers for the Clubhouse Edge Functions.
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

export const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function reply(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json" },
  });
}

// The server-only Supabase key. Older projects provide SUPABASE_SERVICE_ROLE_KEY;
// projects on the new key system may provide SUPABASE_SECRET_KEY(S) instead.
function serverKey(): string {
  const direct = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_SECRET_KEY");
  if (direct) return direct;
  const many = Deno.env.get("SUPABASE_SECRET_KEYS") || "";
  try {
    const v = JSON.parse(many);
    const first = Array.isArray(v) ? v[0] : Object.values(v || {})[0];
    if (typeof first === "string") return first;
  } catch { /* not JSON */ }
  if (many.startsWith("sb_secret_")) return many.split(",")[0].trim();
  throw new Error("No Supabase server key found in the function's environment");
}

export function adminClient() {
  return createClient(Deno.env.get("SUPABASE_URL")!, serverKey(), { auth: { persistSession: false } });
}
