// Trip pass pricing: each golfer's first trip on The Clubhouse is free, and the owner can make a golfer
// free for good. The pass is the per-golfer price times the golfers who are paying, capped per trip,
// and the trip's expense is split among the paying golfers only.
//
// A golfer is followed across comps by their login (members/{uid}.playerId), so joining another comp
// doesn't give a second free trip. Golfers with no login are followed within their comp.
// Which trip used each golfer's free trip, and who the owner made free, is kept in billing/_golfers:
//   { used: { "u:<uid>" | "p:<key>:<pid>": "<key>:<tripId>" }, free: ["<key>:<pid>", ...] }

// deno-lint-ignore no-explicit-any
type Admin = any;
// deno-lint-ignore no-explicit-any
type Obj = Record<string, any>;

const num = (v: unknown) => (v === "" || v === null || v === undefined || isNaN(Number(v)) ? null : Number(v));
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ID = /^[A-Za-z0-9_-]{1,80}$/;

export type Golfer = { pid: string; free: "" | "first" | "owner"; ident: string };
export type Quote = { pp: number; cap: number; amount: number; golfers: Golfer[]; paying: string[] };

const keyOf = (collection: string) => { const m = /^c_([a-z0-9]{1,40})_members$/.exec(collection); return m ? m[1] : collection === "members" ? "main" : ""; };

export async function passQuote(admin: Admin, prefix: string, key: string, tripId: string, t: Obj | null, bill: Obj | null): Promise<Quote> {
  // One price for every paid comp (Owner app › Charges), falling back to the comp's own copy
  const { data: pz } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", "_pricing").maybeSingle();
  const pp = num(pz?.data?.pp) ?? num(bill?.pp) ?? 5, cap = num(pz?.data?.cap) ?? num(bill?.cap) ?? 60;
  const ids: string[] = (Array.isArray(t?.players) ? t!.players : []).map(String).filter((p: string) => ID.test(p));
  const { data: pl } = ids.length ? await admin.from("docs").select("id").eq("collection", prefix + "players").in("id", ids) : { data: [] };
  const pids: string[] = (pl || []).map((r: { id: string }) => r.id);
  const { data: g } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", "_golfers").maybeSingle();
  const used: Obj = g?.data?.used || {};
  const free = new Set<string>((Array.isArray(g?.data?.free) ? g.data.free : []).map(String));
  // Who's linked to a login in this comp, and every comp those logins are in
  const { data: mem } = await admin.from("docs").select("id,data").eq("collection", prefix + "members");
  const uidOf: Record<string, string> = {};
  for (const r of mem || []) if (UUID.test(r.id) && r.data?.playerId) uidOf[String(r.data.playerId)] = r.id;
  const uids = [...new Set(Object.values(uidOf))];
  const alias: Record<string, string[]> = {};
  if (uids.length) {
    const { data: all } = await admin.from("docs").select("id,collection,data").in("id", uids).like("collection", "%members");
    for (const r of all || []) { const k = keyOf(String(r.collection)); if (k && r.data?.playerId) (alias[r.id] = alias[r.id] || []).push(`${k}:${r.data.playerId}`); }
  }
  const here = `${key}:${tripId}`;
  const golfers: Golfer[] = pids.map((pid) => {
    const uid = uidOf[pid];
    const ident = uid ? `u:${uid}` : `p:${key}:${pid}`;
    const mine = [`${key}:${pid}`, ...(uid ? alias[uid] || [] : [])];
    if (mine.some((x) => free.has(x))) return { pid, free: "owner", ident };
    const u = used[ident] || used[`p:${key}:${pid}`];
    return { pid, free: !u || u === here ? "first" : "", ident };
  });
  const paying = golfers.filter((x) => !x.free).map((x) => x.pid);
  const amount = Math.round(Math.min(cap > 0 ? cap : Infinity, pp * paying.length) * 100) / 100;
  return { pp, cap, amount, golfers, paying };
}

// Once a pass is settled, the golfers on their first trip have used it.
export async function markUsed(admin: Admin, key: string, tripId: string, q: Quote) {
  const first = q.golfers.filter((x) => x.free === "first");
  if (!first.length) return;
  const { data: g } = await admin.from("docs").select("data").eq("collection", "billing").eq("id", "_golfers").maybeSingle();
  const cur = g?.data || {};
  const used = { ...(cur.used || {}) };
  for (const x of first) if (!used[x.ident]) used[x.ident] = `${key}:${tripId}`;
  await admin.from("docs").upsert({ collection: "billing", id: "_golfers", data: { ...cur, used }, updated_at: new Date().toISOString() });
}

export const passSplit = (q: Quote) => ({ paying: q.paying, free: q.golfers.filter((x) => x.free).map((x) => ({ pid: x.pid, why: x.free })) });
