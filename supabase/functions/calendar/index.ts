// A golfer's calendar feed, for Apple Calendar (or Google/Outlook) to subscribe to.
//
//   GET /functions/v1/calendar?t=<login id>.<secret>
//
// Calendar apps can't sign in, so the link itself is the key: it carries a long random secret
// that the golfer creates (and can replace) in the app, stored in their private Personal app
// space (p_<login id>_cal/feed, step 30). The feed has:
//   - rounds they've planned in the Personal app (course or simulator, tee time, 4.5 hours unless changed)
//   - Clubhouse weekends they're on, each round with its tee time, and that trip's events (dinners, travel…)
// Times are "floating" local times, so they show as entered on the golfer's phone.
import { adminClient } from "../_shared/server.ts";

type Obj = Record<string, any>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const esc = (s: unknown) => String(s ?? "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
// Lines over 75 octets are folded (RFC 5545)
function fold(line: string): string {
  const enc = new TextEncoder();
  if (enc.encode(line).length <= 75) return line;
  const out: string[] = [];
  let cur = "";
  for (const ch of line) {
    if (enc.encode(cur + ch).length > (out.length ? 74 : 75)) { out.push(cur); cur = ""; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out.join("\r\n ");
}
const ymd = (d: string) => d.replace(/-/g, "");
// Calendar event types besides golf: icon, name, usual length in hours (drives and flights use their worked-out length)
const EV: Record<string, [string, string, number]> = { breakfast: ["🍳", "Breakfast", 1], lunch: ["🥪", "Lunch", 1], dinner: ["🍽️", "Dinner", 2], beers: ["🍻", "Beers", 1], aftergolf: ["🍻", "Beers after golf", 1], drive: ["🚗", "Drive", 0], flight: ["✈️", "Flight", 0], checkin: ["🏨", "Hotel check-in", 0.5], checkout: ["🧳", "Hotel check-out", 0.5], other: ["📅", "Other", 1] };
const isDate = (d: unknown) => typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d);
const isTime = (t: unknown) => typeof t === "string" && /^\d{1,2}:\d{2}/.test(t);
function local(date: string, time: string, addMin = 0): string {
  const [h, m] = time.split(":").map(Number);
  const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10), h, m + addMin));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}00`;
}
function nextDay(date: string): string {
  const d = new Date(date + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}
function vevent(uid: string, title: string, date: string, time: string | null, minutes: number, where: string, notes: string, endDate?: string): string[] {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
  const L = ["BEGIN:VEVENT", `UID:${uid}@theclubhousegolfweekend.com`, `DTSTAMP:${stamp}`, `SUMMARY:${esc(title)}`];
  if (time) L.push(`DTSTART:${local(date, time)}`, `DTEND:${local(date, time, minutes)}`);
  else L.push(`DTSTART;VALUE=DATE:${ymd(date)}`, `DTEND;VALUE=DATE:${endDate ? nextDay(endDate) : nextDay(date)}`);
  if (where) L.push(`LOCATION:${esc(where)}`);
  if (notes) L.push(`DESCRIPTION:${esc(notes)}`);
  L.push("END:VEVENT");
  return L;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  const t = url.searchParams.get("t") || "";
  const [id, secret] = t.split(".");
  const nope = (s: number, m: string) => new Response(m, { status: s, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  if (!UUID.test(id || "") || !/^[0-9a-f]{32,128}$/.test(secret || "")) return nope(404, "Not found");
  const admin = adminClient();
  try {
    const { data: feed } = await admin.from("docs").select("data").eq("collection", `p_${id}_cal`).eq("id", "feed").maybeSingle();
    if (!feed || !feed.data || feed.data.token !== secret || feed.data.off) return nope(404, "Not found");

    const lines: string[] = [];
    const since = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10);

    // 1. Planned rounds from the Personal app
    const { data: plans } = await admin.from("docs").select("id,data").eq("collection", `p_${id}_plans`);
    for (const p of plans || []) {
      const x: Obj = p.data || {};
      if (!isDate(x.date) || x.date < since) continue;
      const ev = EV[String(x.kind || "")];
      const sim = x.kind === "sim", lesson = x.kind === "lesson", course = !ev && !sim && !lesson;
      const place = String(x.place || "").slice(0, 120);
      const title = ev ? `${ev[0]} ${ev[1]}${place ? (x.kind === "other" ? " " : ": ") + place : ""}`
        : `${sim ? "🎮" : lesson ? "🏌️" : "⛳"} ${lesson ? "Golf lesson" + (place ? ": " + place : "") : place || (sim ? "Simulator golf" : "Golf")}${course && x.hole && Number(x.hole) !== 1 ? ` (off the ${x.hole}${Number(x.hole) === 10 ? "th" : ""})` : ""}`;
      const mins = Math.round((Number(x.hours) > 0 && Number(x.hours) <= 24 ? Number(x.hours) : ev ? ev[2] : sim ? 1.5 : lesson ? 1 : 4.5) * 60);
      const notes = [course && x.hole ? `Tee off hole ${x.hole}` : "", x.fno ? `Flight ${String(x.fno).slice(0, 12)}` : "", String(x.travel || ""), String(x.notes || "")].filter(Boolean).join("\n");
      lines.push(...vevent(`plan-${p.id}`, title, x.date, isTime(x.tee) ? x.tee : null, mins, sim ? place : place, notes));
    }

    // 2. Clubhouse weekends this golfer is on, in every comp they belong to
    const { data: mem } = await admin.from("docs").select("collection,data").like("collection", "%members").eq("id", id);
    for (const m of mem || []) {
      const pre = String(m.collection).replace(/members$/, "");
      if (pre && !/^c_[a-z0-9]{1,40}_$/.test(pre)) continue;
      const pid = m.data && m.data.playerId;
      if (!pid) continue;
      const [{ data: trips }, { data: courses }, { data: events }] = await Promise.all([
        admin.from("docs").select("id,data").eq("collection", pre + "trips"),
        admin.from("docs").select("id,data->name").eq("collection", pre + "courses"),
        admin.from("docs").select("id,data").eq("collection", pre + "events"),
      ]);
      const cname: Record<string, string> = {};
      for (const c of courses || []) cname[c.id] = String((c as Obj).name || "");
      for (const tr of trips || []) {
        const T: Obj = tr.data || {};
        if (!Array.isArray(T.players) || !T.players.includes(pid) || T.approxDates || T.virtual) continue;
        if (isDate(T.end) && T.end < since) continue;
        const name = String(T.name || "Golf weekend").slice(0, 80);
        if (isDate(T.start)) lines.push(...vevent(`trip-${pre}${tr.id}`, `🏌️ ${name}`, T.start, null, 0, String(T.location || ""), "The Clubhouse golf weekend", isDate(T.end) ? T.end : T.start));
        for (const [i, r] of (Array.isArray(T.rounds) ? T.rounds : []).entries()) {
          if (!isDate(r.date)) continue;
          const course = r.courseName || cname[r.courseId] || "";
          const title = `⛳ ${name}: ${r.name && !/^Round \d+$/.test(r.name) ? r.name : course || "Round " + (i + 1)}`;
          lines.push(...vevent(`round-${pre}${tr.id}-${r.id || i}`, title, r.date, isTime(r.tee) ? r.tee : null, 270, course, r.notes ? String(r.notes) : ""));
        }
        // That trip's events (dinners, travel…) between its start and end
        if (isDate(T.start) && isDate(T.end)) {
          for (const e of events || []) {
            const E: Obj = e.data || {};
            if (!isDate(E.date) || E.date < T.start || E.date > T.end || (E.pend && E.pend.kind === "add")) continue;
            let mins = 120;
            if (isTime(E.time) && isTime(E.end)) {
              const [a, b] = [E.time, E.end].map((s: string) => +s.split(":")[0] * 60 + +s.split(":")[1]);
              if (b > a) mins = b - a;
            }
            else if (EV[String(E.kind || "")] && EV[String(E.kind)][2]) mins = Math.round(EV[String(E.kind)][2] * 60);
            lines.push(...vevent(`event-${pre}${e.id}`, `${(EV[String(E.kind || "")] || ["📅"])[0]} ${String(E.title || "Event")}`, E.date, isTime(E.time) ? E.time : null, mins, String(E.location || ""), [E.fno ? `Flight ${String(E.fno).slice(0, 12)}` : "", String(E.travel || ""), String(E.notes || "")].filter(Boolean).join("\n")));
          }
        }
      }
    }

    const body = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//The Clubhouse//Golf calendar//EN", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
      "X-WR-CALNAME:The Clubhouse golf", "X-PUBLISHED-TTL:PT1H", "REFRESH-INTERVAL;VALUE=DURATION:PT1H", ...lines, "END:VCALENDAR"].map(fold).join("\r\n") + "\r\n";
    return new Response(body, { status: 200, headers: { "Content-Type": "text/calendar; charset=utf-8", "Cache-Control": "no-store", "Content-Disposition": 'inline; filename="clubhouse.ics"' } });
  } catch (e) {
    console.error("calendar", (e as Error).message);
    return nope(500, "Calendar unavailable");
  }
});
