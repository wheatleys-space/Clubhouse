// Pro Shop: the Clubhouse order for a comp's trip, worked out from the database (never from the phone).
// The trip manager (or an admin) pays The Clubhouse for every Clubhouse-sourced item in one go; the golfers'
// shares are already on the trip expenses. Used by `checkout` (to charge) and `stripe` (to record what was paid).

export const SHOP_PRICE: Record<string, number> = { cap: 35, shirt: 85, stubby: 15, towel: 30, jug: 250, jacket: 180 };
export const SHOP_NAME: Record<string, string> = { cap: "Cap", shirt: "Golf polo", stubby: "Stubby holder", towel: "Golf towel", jug: "Champion's jug", jacket: "Green jacket" };
const ITEMS = Object.keys(SHOP_PRICE);
const ID = /^[A-Za-z0-9_-]{1,80}$/;

// Where an item comes from for this comp: "club" (The Clubhouse), "tm" (the trip manager's DIY) or "off".
// Same rule as the app: the trip manager's pick wins; otherwise The Clubhouse if the owner has it on.
// deno-lint-ignore no-explicit-any
export function shopSrc(k: string, sw: any, tm: any): string {
  const u = tm?.use?.[k];
  if (u === "club") return sw?.[k] ? "club" : "off";
  if (u === "tm" || u === "off") return u;
  return sw?.[k] ? "club" : (tm?.on?.[k] ? "tm" : "off");
}

export type ShopLine = { k: string; name: string; n: number; price: number; detail: Record<string, number> };

// deno-lint-ignore no-explicit-any
export async function shopOrder(admin: any, prefix: string) {
  const get = async (collection: string, id: string) => (await admin.from("docs").select("data").eq("collection", collection).eq("id", id).maybeSingle()).data?.data || null;
  const [cfg, st, tm, sw] = await Promise.all([get(prefix + "config", "main"), get(prefix + "merch", "_settings"), get(prefix + "merch", "_tmsettings"), get("billing", "_merch")]);
  const tripId = String(st?.tripId || cfg?.currentTripId || "");
  const t = ID.test(tripId) ? await get(prefix + "trips", tripId) : null;
  const players = new Set<string>((Array.isArray(t?.players) ? t.players : []).map(String));
  const { data: rows } = await admin.from("docs").select("id,data").eq("collection", prefix + "merch");
  // deno-lint-ignore no-explicit-any
  // After the closing date there are no cancellations: someone who pulls out still counts (the trip manager
  // decides who pays for it). Before then, only golfers still on the trip count.
  const today = new Date(Date.now() + 10 * 3600e3).toISOString().slice(0, 10);
  const wk = Number.isFinite(Number(sw?.closeWeeks)) && sw?.closeWeeks != null ? Number(sw.closeWeeks) : 4;
  const start = /^\d{4}-\d{2}-\d{2}$/.test(String(t?.start || "")) ? new Date(String(t.start) + "T00:00:00Z") : null;
  const closeDate = start ? new Date(start.getTime() - Math.round(7 * wk) * 864e5).toISOString().slice(0, 10) : "";
  const closed = !!closeDate && today > closeDate;
  // deno-lint-ignore no-explicit-any
  const orders = (rows || []).filter((r: any) => !String(r.id).startsWith("_") && !String(r.id).startsWith("tm_") && r.data?.pid && (closed || players.has(String(r.data.pid)))).map((r: any) => r.data);
  const mins = { ...(cfg?.merchMin || {}), ...(sw?.mins || {}) };
  const short: string[] = [];
  const lines: ShopLine[] = [];
  // The owner's own extra products: Clubhouse only (or switched off by the trip manager), priced by the owner.
  // deno-lint-ignore no-explicit-any
  const extra = new Map<string, any>((Array.isArray(sw?.extra) ? sw.extra : []).filter((x: any) => x && ID.test(String(x.k || "")) && x.nm && !ITEMS.includes(String(x.k))).map((x: any) => [String(x.k), x]));
  for (const k of [...ITEMS, ...extra.keys()]) {
    const ex = extra.get(k);
    if (ex ? (tm?.use?.[k] === "off" || !ex.on) : shopSrc(k, sw, tm) !== "club") continue;
    const p = Number(sw?.prices?.[k] ?? (ex ? ex.price : cfg?.merchPrices?.[k]));
    const price = Number.isFinite(p) && p >= 0 ? p : (ex ? 0 : SHOP_PRICE[k]);
    if (!(price > 0)) continue;
    const nm = ex ? String(ex.nm).slice(0, 40) : SHOP_NAME[k];
    const detail: Record<string, number> = {};
    let n = 0;
    if (k === "jug" || k === "jacket") {
      if (st?.group?.[k]) { n = 1; detail[k === "jacket" && st?.group?.jacketS ? "Size " + String(st.group.jacketS).slice(0, 6) : "Group order"] = 1; }
    } else {
      const mode = ex ? "golfer" : st?.mode?.[k] || (st?.colour?.[k] ? "tm" : "golfer");
      const fixed = mode === "tm" ? String(st?.colour?.[k] || "") : "";
      for (const o of orders) {
        const it = o.items?.[k];
        if (!it) continue;
        n++;
        const label = (ex ? [String(it.c || ""), String(it.s || "")].filter(Boolean).join(" ") || "Ordered" : [fixed || String(it.c || "Any colour"), k === "shirt" ? String(it.s || "no size") : ""].filter(Boolean).join(" ")).slice(0, 40);
        detail[label] = (detail[label] || 0) + 1;
      }
    }
    const min = Math.floor(Number(mins[k] ?? ex?.min) || 0);
    if (n && min > n && k !== "jug" && k !== "jacket") short.push(`${nm}: ${n} of ${min}`);
    const tname = st?.tname?.[k] && t?.name && ["cap", "shirt", "stubby", "towel"].includes(k) ? String(t.name).slice(0, 40) : "";
    if (n) lines.push({ k, name: nm + (tname ? ` with "${tname}" under the logo` : ""), n, price, detail });
  }
  const total = Math.round(lines.reduce((a, l) => a + l.n * l.price, 0) * 100) / 100;
  return { tripId, trip: t, cfg, st, lines, total, short, closed };
}
