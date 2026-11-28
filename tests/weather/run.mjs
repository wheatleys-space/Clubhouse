// Drives the weather function against an in-memory database and a fake Open-Meteo.
const docs = new Map(), locks = new Set(); const k = (c, i) => c + '|' + i;
let fetches = 0; globalThis.__prompts = [];
const OFF = 11 * 3600; // AEDT
const now = Date.now();
const local = new Date(now + OFF * 1000 + 90 * 60000); // tee in 90 minutes, local time
const rdDate = local.toISOString().slice(0, 10), rdTee = local.toISOString().slice(11, 16);
const late = new Date(now + OFF * 1000 + 5 * 3600000); // another round 5h away: not due yet
function q(table) {
  const st = { f: [], or: null, single: false, inIds: null, op: 'select', rows: null };
  const b = {
    select() { return b; }, eq(f, v) { st.f.push([f, v]); return b; }, or(x) { st.or = x; return b; },
    in(f, v) { st.inIds = v; return b; }, order() { return b; }, range() { return b; }, maybeSingle() { st.single = true; return b; },
    upsert(r) { st.op = 'upsert'; st.rows = [].concat(r); return b; }, insert(r) { st.op = 'insert'; st.rows = [].concat(r); return b; },
    then(res, rej) { return Promise.resolve().then(run).then(res, rej); }
  };
  function run() {
    if (table === 'locks') { const key = st.rows[0].key; if (locks.has(key)) return { error: { code: '23505' } }; locks.add(key); return { error: null }; }
    if (st.op === 'upsert') { st.rows.forEach(r => docs.set(k(r.collection, r.id), r)); return { error: null }; }
    let rows = [...docs.values()];
    if (st.or) rows = rows.filter(r => r.collection === 'trips' || r.collection.endsWith('_trips'));
    rows = rows.filter(r => st.f.every(([f, v]) => r[f] === v));
    if (st.inIds) rows = rows.filter(r => st.inIds.includes(r.id));
    if (st.single) return { data: rows[0] || null, error: null };
    return { data: rows, error: null };
  }
  return b;
}
globalThis.__admin = { from: q, rpc: async () => ({ data: null, error: null }) };
globalThis.fetch = async (url) => {
  fetches++; const u = new URL(url);
  if (u.host.startsWith('geocoding')) return { ok: true, json: async () => ({ results: [{ name: 'Canberra', admin1: 'Australian Capital Territory', latitude: -35.28, longitude: 149.13 }, { name: 'Canberra', admin1: 'Queensland', latitude: -1, longitude: 1 }] }) };
  const days = [...Array(16)].map((_, i) => new Date(now + OFF * 1000 + i * 864e5).toISOString().slice(0, 10));
  const hours = []; days.forEach(d => { for (let h = 0; h < 24; h++) hours.push(`${d}T${String(h).padStart(2, '0')}:00`) });
  return { ok: true, json: async () => ({ utc_offset_seconds: OFF, timezone: 'Australia/Sydney',
    daily: { time: days, weather_code: days.map((_, i) => i ? 61 : 1), temperature_2m_max: days.map(() => 27.4), temperature_2m_min: days.map(() => 12.6), precipitation_probability_max: days.map((_, i) => i ? 70 : 5), precipitation_sum: days.map((_, i) => i ? 4.2 : 0), wind_speed_10m_max: days.map(() => 38), wind_direction_10m_dominant: days.map(() => 270) },
    hourly: { time: hours, temperature_2m: hours.map(() => 24), precipitation_probability: hours.map(() => 10), precipitation: hours.map(() => 0), weather_code: hours.map(() => 2), wind_speed_10m: hours.map(() => 30), wind_gusts_10m: hours.map(() => 45), wind_direction_10m: hours.map(() => 260) } }) };
};
globalThis.Deno = { env: { get: () => undefined }, serve: (h) => { globalThis.__handler = h; } };
const trip = { name: 'Canberra Mar 2027', venue: 'Canberra', state: 'ACT', country: 'AU', start: rdDate, end: rdDate, players: ['p1'],
  rounds: [{ id: 'r1', name: 'Round 1', courseName: 'Gold Creek', date: rdDate, tee: rdTee }, { id: 'r2', name: 'Round 2', courseName: 'Royal Canberra', date: late.toISOString().slice(0, 10), tee: late.toISOString().slice(11, 16) }] };
docs.set(k('trips', 'trip1'), { collection: 'trips', id: 'trip1', data: trip });
docs.set(k('t_trips', 'trip1'), { collection: 't_trips', id: 'trip1', data: trip });
docs.set(k('players', 'p1'), { collection: 'players', id: 'p1', data: { name: 'Kevin Smith', nick: 'Big Kev' } });
docs.set(k('messages', 'm1'), { collection: 'messages', id: 'm1', data: { pid: 'p1', text: "I'll break 90 this time, mark my words", ts: now - 3600000 } });
docs.set(k('messages', 'm2'), { collection: 'messages', id: 'm2', data: { pid: 'claude', bot: true, text: 'an old bot roast', ts: now - 1800000 } });
docs.set(k('trips', 'old'), { collection: 'trips', id: 'old', data: { ...trip, start: '2020-01-01', end: '2020-01-03' } });
await import('./weather.mjs');
let ok = 0, bad = 0; const t = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); c ? ok++ : bad++; };

const r1 = await __handler(new Request('http://x', { method: 'POST' }));
const w = docs.get(k('weather', 'trip1'))?.data;
t(w && w.place === 'Canberra, Australian Capital Territory', 'finds the right Canberra (ACT, not QLD)');
t(w && w.days.length === 16 && w.days[0].summary === 'Windy, mostly sunny' && w.days[0].max === 27 && w.days[1].rainMm === '4.2 mm' && w.days[0].wind === 'W 38 km/h', 'forecast days are in the shape the app reads');
t(w && w.rounds.r1 && w.rounds.r1.summary === 'Warm with a stiff westerly', 'pre-round advice written for the round teeing off in 90 minutes');
t(w && !w.rounds.r2, 'no advice yet for the round 5 hours away');
const msg = docs.get(k('messages', 'wx_trip1_r1'))?.data;
t(msg && msg.bot && msg.pid === 'claude' && /^⛳🔥 Round 1 weather roast: Warm with a stiff westerly\./.test(msg.text), 'roast posted in the chat as Claude, in the old roast style');
t(/Big Kev: I'll break 90/.test(__prompts[0].prompt) && !/old bot roast/.test(__prompts[0].prompt), 'Claude gets the group chat as ammunition, without bot messages');
t(__prompts.length === 1 && /Big Kev/.test(__prompts[0].prompt) && /Gold Creek/.test(__prompts[0].prompt) && /gusting 45/.test(__prompts[0].prompt), 'Claude gets the course, golfers and hour-by-hour forecast');
t(!docs.has(k('weather', 'old')), 'skips trips that are over');
const tw = docs.get(k('t_weather', 'trip1'))?.data;
t(tw && tw.days.length === 16, 'test mode gets its own forecast copy');

const before = fetches;
await __handler(new Request('http://x', { method: 'POST' }));
t(__prompts.length === 1 && fetches === before, 'running again 15 minutes later does nothing (no duplicate roast, no extra fetch)');
t(docs.get(k('t_weather', 'trip1'))?.data.rounds.r1, 'test mode picks up the real advice without paying for its own');
console.log(bad ? `\n${bad} failed` : '\nAll passed'); process.exit(bad ? 1 : 0);
