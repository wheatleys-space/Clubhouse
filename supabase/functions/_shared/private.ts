// Private payment details (card payers' emails, delivery addresses and phone numbers) are kept in
// billing/_private, which only owners and the server can read. Each comp's own billing doc, which
// everyone in that comp can read, holds only what the app needs: what's paid, how much and by whom.
//   { [compKey]: { passes: { [tripId]: { email } }, shop: { [tripId]: { email, address, phone } }, deliver: "address" } }

// deno-lint-ignore no-explicit-any
type Admin = any;
// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

export async function privGet(admin: Admin, key: string): Promise<Obj> {
  const { data } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", "_private").maybeSingle();
  return data?.data?.[key] || {};
}

// Merge into one comp's private record. Empty values are left out, so nothing already kept is wiped.
export async function privPut(admin: Admin, key: string, path: "passes" | "shop" | "deliver", trip: string, val: Obj | string) {
  const { data } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", "_private").maybeSingle();
  const all = data?.data || {};
  const mine = { ...(all[key] || {}) };
  if (path === "deliver") { if (!val) return; mine.deliver = val; }
  else {
    const clean = Object.fromEntries(Object.entries(val as Obj).filter(([, v]) => v));
    if (!Object.keys(clean).length) return;
    mine[path] = { ...(mine[path] || {}), [trip]: { ...((mine[path] || {})[trip] || {}), ...clean } };
  }
  await admin.from("docs").upsert({ collection: "billing", id: "_private", data: { ...all, [key]: mine }, updated_at: new Date().toISOString() });
}
