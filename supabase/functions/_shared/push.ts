// Sending push notifications. The server makes its own keys the first time
// (kept in app_settings, which only the server can read), so nobody has to
// handle them.
import webpush from "npm:web-push@3.6.7";

const SUBJECT = "https://theclubhousegolfweekend.com/";

// deno-lint-ignore no-explicit-any
type Admin = any;
export type Payload = { title: string; body: string; url?: string; tag?: string };

// deno-lint-ignore no-explicit-any
async function setting(admin: Admin, key: string): Promise<string | null> {
  const { data } = await admin.from("app_settings").select("value").eq("key", key).maybeSingle();
  return data ? data.value : null;
}

export async function vapidKeys(admin: Admin) {
  let pub = await setting(admin, "vapid_public"), priv = await setting(admin, "vapid_private");
  if (!pub || !priv) {
    const k = webpush.generateVAPIDKeys();
    // Insert only if missing, so two first calls at once can't end up with different keys.
    await admin.from("app_settings").upsert([{ key: "vapid_private", value: k.privateKey }, { key: "vapid_public", value: k.publicKey }], { onConflict: "key", ignoreDuplicates: true });
    pub = await setting(admin, "vapid_public"); priv = await setting(admin, "vapid_private");
  }
  return { publicKey: pub!, privateKey: priv! };
}

// Claim a key so the same thing is only ever pushed once. True if this call won.
export async function claim(admin: Admin, key: string): Promise<boolean> {
  const { error } = await admin.from("push_sent").insert({ key: key.slice(0, 300) });
  return !error;
}

// Everyone's settings (or {} if they haven't set any).
// deno-lint-ignore no-explicit-any
export async function prefsFor(admin: Admin, uids: string[]): Promise<Record<string, any>> {
  if (!uids.length) return {};
  const { data } = await admin.from("user_prefs").select("uid,data").in("uid", uids);
  // deno-lint-ignore no-explicit-any
  return Object.fromEntries((data || []).map((r: any) => [r.uid, r.data || {}]));
}

// Send to every phone of these logins. Phones that have gone away are forgotten.
export async function sendTo(admin: Admin, uids: string[], payload: Payload): Promise<number> {
  if (!uids.length) return 0;
  const { data: all } = await admin.from("push_subs").select("endpoint,uid,sub").in("uid", uids);
  if (!all || !all.length) return 0;
  // Each phone says which app turned notifications on (main, personal, owner, or both when they
  // share one). Send to the matching app only, so the green and yellow apps don't both buzz.
  // Someone who only has the other app's notifications on still gets it there.
  const want = /\/personal\//.test(payload.url || "") ? "personal" : /\/owner\//.test(payload.url || "") ? "owner" : "main";
  const appOf = (x: { sub: { app?: string } }) => (x.sub && x.sub.app) || "both";
  const subs: { endpoint: string; uid: string; sub: webpush.PushSubscription }[] = [];
  for (const u of new Set(all.map((x: { uid: string }) => x.uid))) {
    const mine = all.filter((x: { uid: string }) => x.uid === u);
    const hit = mine.filter((x: { sub: { app?: string } }) => appOf(x) === want || appOf(x) === "both");
    subs.push(...(hit.length ? hit : mine));
  }
  const keys = await vapidKeys(admin);
  const body = JSON.stringify({ ...payload, title: payload.title.slice(0, 80), body: payload.body.slice(0, 300) });
  let sent = 0;
  await Promise.all(subs.map(async (s: { endpoint: string; sub: webpush.PushSubscription }) => {
    try {
      await webpush.sendNotification(s.sub, body, {
        vapidDetails: { subject: SUBJECT, publicKey: keys.publicKey, privateKey: keys.privateKey },
        TTL: 6 * 3600, urgency: "normal",
      });
      sent++;
      await admin.from("push_subs").update({ last_ok: new Date().toISOString() }).eq("endpoint", s.endpoint);
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await admin.from("push_subs").delete().eq("endpoint", s.endpoint);
      else console.error("push failed", code, (e as Error).message);
    }
  }));
  return sent;
}

// Owners' logins (for "X wants to join").
export async function ownerUids(admin: Admin): Promise<string[]> {
  const { data: owners } = await admin.from("allowed_users").select("email").eq("is_owner", true);
  const emails = (owners || []).map((o: { email: string }) => o.email);
  if (!emails.length) return [];
  const { data: subs } = await admin.from("push_subs").select("uid,email").in("email", emails);
  return [...new Set((subs || []).map((s: { uid: string }) => s.uid))] as string[];
}
