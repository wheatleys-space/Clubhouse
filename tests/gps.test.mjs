// Tests the GPS tab (gps.js) with a simulated phone position and a made-up OpenStreetMap hole.
// Run: node tests/gps.test.mjs   (from the repo root)
import { createRequire } from 'module';
import http from 'http';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const server = http.createServer((req, res) => {
  const p = path.join(root, decodeURIComponent(req.url.split('?')[0]).replace(/^\/$/, '/index.html'));
  if (!p.startsWith(root) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': p.endsWith('.js') ? 'text/javascript' : 'text/html' });
  fs.createReadStream(p).pipe(res);
}).listen(0);
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// A par 4 running 350 m due north from the tee, near Canberra.
const T = { lat: -35.2000, lon: 149.1000 };
const mN = (m) => m / 111195;                                   // metres north -> degrees latitude
const mE = (m) => m / (111195 * Math.cos(T.lat * Math.PI / 180)); // metres east -> degrees longitude
const P = (n, e) => ({ lat: +(T.lat + mN(n)).toFixed(7), lon: +(T.lon + mE(e)).toFixed(7) });
const circle = (n0, e0, r, k = 16) => [...Array(k + 1)].map((_, i) => P(n0 + r * Math.cos(2 * Math.PI * i / k), e0 + r * Math.sin(2 * Math.PI * i / k)));
const overpass = { elements: [
  { type: 'way', tags: { golf: 'hole', ref: '1', par: '4' }, geometry: [P(0, 0), P(200, 0), P(350, 0)] },
  { type: 'way', tags: { golf: 'green' }, geometry: circle(350, 0, 15) },              // front 335, back 365
  { type: 'way', tags: { golf: 'bunker' }, geometry: circle(330, 22, 6) },             // greenside bunker
  { type: 'way', tags: { golf: 'water_hazard' }, geometry: [P(120, -30), P(120, 30), P(140, 30), P(140, -30), P(120, -30)] }, // water 120-140 m
  { type: 'way', tags: { golf: 'bunker' }, geometry: circle(200, 400, 6) },            // a bunker on another hole: ignore
  { type: 'way', tags: { golf: 'fairway' }, geometry: [P(150, -15), P(320, -15), P(320, 15), P(150, 15), P(150, -15)] },
] };

const browser = await chromium.launch();
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, geolocation: { latitude: T.lat, longitude: T.lon, accuracy: 5 }, permissions: ['geolocation'] });
const pg = await ctx.newPage();
const errors = [];
pg.on('pageerror', e => errors.push(e.message));
await pg.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
await pg.route('**/config.js', r => r.fulfill({ contentType: 'text/javascript', body: "window.CLUBHOUSE_CONFIG={SUPABASE_URL:'https://fake.supabase.co',SUPABASE_ANON_KEY:'anon'};" }));
await pg.route(/cdn\.jsdelivr\.net\/npm\/@supabase/, r => r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(root, 'tests/fake-supabase.js'), 'utf8') }));
let overpassCalls = 0;
await pg.route(/overpass-api\.de/, r => { overpassCalls++; r.fulfill({ contentType: 'application/json', body: JSON.stringify(overpass) }); });
await pg.goto(`http://localhost:${server.address().port}/`);
await pg.waitForFunction(() => typeof MODE !== 'undefined' && MODE === 'live');

// A trip today with one round at our made-up course
await pg.evaluate(() => {
  const f = window.__fake, d = new Date().toISOString().slice(0, 10);
  f.insert('players', 'p1', { name: 'Dave Wheatley', ga: 20 });
  f.insert('members', 'uid-mel', { playerId: 'p1' });
  f.insert('courses', 'c1', { name: 'Test Links', par: Array(18).fill(4), si: [...Array(18)].map((_, i) => i + 1) });
  f.insert('trips', 't1', { name: 'Test trip', start: d, end: d, players: ['p1'], rounds: [{ id: 'r1', name: 'Round 1', courseId: 'c1', courseName: 'Test Links', date: d, tee: '07:00', ldHole: 0, par: Array(18).fill(4), si: [...Array(18)].map((_, i) => i + 1) }] });
  f.insert('config', 'main', { currentTripId: 't1', roles: { admin: ['p1'] } });
});
await pg.waitForFunction(() => S.trips.t1 && S.courses.c1 && UI.me === 'p1');
const open = (hole) => pg.evaluate((h) => { try { closeModal(); } catch (e) {} UI.tab = 'score'; UI.golfView = 'enter'; UI.roundId = 'r1'; UI.hole = h; UI.holeMode = 'gps'; render(); }, hole);
const nums = () => pg.evaluate(() => Object.fromEntries([...document.querySelectorAll('.gpsd')].map(d => [d.querySelector('.l').textContent, +d.querySelector('.v').textContent])));

// ---- On the 1st tee
await open(1);
await pg.waitForFunction(() => document.querySelectorAll('.gpsd').length >= 3, null, { timeout: 10000 });
let n = await nums();
ok(near(n.Centre, 350, 2) && near(n.Front, 335, 2) && near(n.Back, 365, 2), `green distances from the tee: front ${n.Front}, centre ${n.Centre}, back ${n.Back}`);
ok(near(n.Water, 120, 2) && near(n['Water carry'], 140, 2), `water across the fairway: reach ${n.Water}, carry ${n['Water carry']}`);
ok(near(n.Bunker, 325, 3) && near(n['Bunker carry'], 337, 3), `greenside bunker: reach ${n.Bunker}, carry ${n['Bunker carry']}`);
ok(!('Bunker carry' in n && n.Bunker > 400), "a bunker on another hole isn't listed");
ok(await pg.evaluate(() => document.querySelector('.gpsm svg polygon') !== null && /\b350\b/.test(document.querySelector('.gpsbig').textContent)), 'the hole is drawn, with the centre distance in big numbers');
ok(overpassCalls === 1, 'the course map is loaded once');

// ---- Tap the drawing to set a target
await pg.evaluate(() => {
  // Tap halfway between you and the green, on the drawing.
  const svg = document.querySelector('.gpsm svg'), r = svg.getBoundingClientRect(), d = GPSS.drawnAt;
  const me = gpsHole(1, GPSS.pos, GPSS.data, null), toXY = (p) => { const R = 6371000, rad = Math.PI / 180; const v = { x: (p.lon - d.o.lon) * rad * R * Math.cos(d.o.lat * rad), y: (p.lat - d.o.lat) * rad * R }; const c = Math.cos(d.ang), s = Math.sin(d.ang); const w = { x: v.x * c - v.y * s, y: v.x * s + v.y * c }; return { x: d.W / 2 + (w.x - d.cx) * d.k, y: d.H / 2 - (w.y - d.cy) * d.k }; };
  const mid = { lat: (GPSS.pos.lat + me.centre.lat) / 2, lon: (GPSS.pos.lon + me.centre.lon) / 2 }, q = toXY(mid);
  const scale = Math.min(r.width / d.W, r.height / d.H), ox = r.left + (r.width - d.W * scale) / 2, oy = r.top + (r.height - d.H * scale) / 2;
  ACT.gpsTap(document.querySelector('.gpsm'), { clientX: ox + q.x * scale, clientY: oy + q.y * scale });
});
await pg.waitForFunction(() => /to target/.test(document.querySelector('.gpstag').textContent));
const tg = await pg.evaluate(() => [+document.querySelector('.gpsbig').textContent, document.querySelector('.gpstag').textContent]);
ok(near(tg[0], 175, 4) && /17\d m on to the green/.test(tg[1]), `tapping halfway shows ${tg[0]} m to the target and the rest to the green (${tg[1]})`);
await pg.evaluate(() => ACT.gpsClear());

// ---- Measure a drive on the longest drive hole: Hit shot on the tee, walk 230 m, At my ball
ok(await pg.evaluate(() => !!document.querySelector('[data-act=gpsHit]') && /Longest drive hole/.test(document.getElementById('view').textContent)), 'there is a Hit shot button, and it says this is the longest drive hole');
await pg.evaluate(() => ACT.gpsHit());
await open(1);
ok(await pg.evaluate(() => !!document.querySelector('[data-act=gpsAtBall]') && !!document.querySelector('[data-act=gpsCancelShot]')), 'after Hit shot, there are At my ball and Cancel buttons');
await ctx.setGeolocation({ latitude: T.lat + mN(230), longitude: T.lon, accuracy: 5 });
await pg.waitForFunction(() => GPSS.pos && GPSS.pos.lat > -35.199, null, { timeout: 10000 });
await pg.evaluate(() => render());
n = await nums();
ok(near(n.Shot, 230, 2) && near(n.Centre, 120, 2), `walking to the ball measures the shot (${n.Shot} m) and updates the distance (${n.Centre} m to go)`);
ok(!('Water' in n), "water you've already passed isn't listed");
await pg.evaluate(() => ACT.gpsAtBall());
ok(await pg.evaluate(() => /23\d m saved as your longest drive on the 1st/.test(document.getElementById('toast').textContent)), 'At my ball says how far the drive went and that it was saved');
await pg.waitForFunction(() => { const c = S.scores[cid('t1', 'r1', 'p1')]; return c && c.ld >= 229 && c.ld <= 231; }, null, { timeout: 5000 });
ok(true, 'the drive is saved as your longest drive on the scorecard');
// A second shot on the same hole (not from the tee) doesn't replace the drive
await pg.evaluate(() => ACT.gpsHit());
await ctx.setGeolocation({ latitude: T.lat + mN(330), longitude: T.lon, accuracy: 5 });
await pg.waitForFunction(() => GPSS.pos && GPSS.pos.lat > -35.1971, null, { timeout: 10000 });
await pg.evaluate(() => ACT.gpsAtBall());
ok(await pg.evaluate(() => /wasn't hit from the tee/.test(document.getElementById('toast').textContent) && S.scores[cid('t1', 'r1', 'p1')].ld <= 231), "a second shot isn't saved over your drive");

// ---- A hole that isn't mapped: save the green while standing on it
await ctx.setGeolocation({ latitude: T.lat + mN(500), longitude: T.lon + mE(100), accuracy: 4 });
await pg.waitForFunction(() => GPSS.pos && GPSS.pos.lat > -35.1958, null, { timeout: 10000 });
await open(2);
ok(await pg.evaluate(() => /isn't on the map here/.test(document.getElementById('view').textContent) && !!document.querySelector('[data-act=gpsSaveGreen]')), "an unmapped hole says so and offers to save the green");
await pg.evaluate(() => { GPSS.saveMs = 1500; ACT.gpsSaveGreen(document.querySelector('[data-act=gpsSaveGreen]')); });
// While saving, two more readings arrive a couple of metres either side of the middle
await ctx.setGeolocation({ latitude: T.lat + mN(502), longitude: T.lon + mE(100), accuracy: 4 });
await new Promise(r => setTimeout(r, 300));
await ctx.setGeolocation({ latitude: T.lat + mN(498), longitude: T.lon + mE(100), accuracy: 4 });
await pg.waitForFunction(() => S.courses.c1.greens && S.courses.c1.greens[2], null, { timeout: 8000 });
ok(await pg.evaluate(() => { const g = S.courses.c1.greens[2], d = Math.abs(g.lat - (-35.2 + 500 / 111195)) * 111195; return d < 1.5; }), 'saving a green averages the readings taken while you stand there');
await ctx.setGeolocation({ latitude: T.lat + mN(400), longitude: T.lon + mE(100), accuracy: 4 });
await pg.waitForFunction(() => GPSS.pos && GPSS.pos.lat < -35.1960, null, { timeout: 10000 });
await open(2);
n = await nums();
ok(near(n.Centre, 100, 2) && !('Front' in n), `after saving, the 2nd shows ${n.Centre} m to the saved centre for everyone`);

// ---- At home: check the course's map, then preview a hole from its tee
await pg.route(/nominatim\.openstreetmap\.org/, r => r.fulfill({ contentType: 'application/json', body: JSON.stringify([{ name: 'Test Links Golf Club', display_name: 'Test Links Golf Club, Canberra, ACT, Australia', type: 'golf_course', lat: String(T.lat + mN(200)), lon: String(T.lon) }]) }));
await ctx.setGeolocation({ latitude: T.lat + mN(9000), longitude: T.lon, accuracy: 10 });   // about 9 km away
await pg.waitForFunction(() => GPSS.pos && GPSS.pos.lat > -35.12, null, { timeout: 10000 });
await open(1);
ok(await pg.evaluate(() => /not at the course yet/.test(document.getElementById('view').textContent) && !!document.querySelector('[data-act=gpsCheck]')), "away from the course it says so and offers to check the course's map");
await pg.evaluate(() => ACT.gpsCheck(document.querySelector('[data-act=gpsCheck]')));
await pg.waitForFunction(() => GPSS.preview && !GPSS.checking);
await open(1);
const chk = await pg.evaluate(() => document.getElementById('view').textContent);
ok(/Test Links Golf Club/.test(chk) && /1 numbered hole, 1 greens on the map/.test(chk) && /save each green/.test(chk), 'the check says how much of the course is mapped and what to do about the rest');
await pg.evaluate(() => ACT.gpsPreview());
await open(1);
n = await nums();
ok(near(n.Centre, 350, 2) && near(n.Front, 335, 2) && /Preview of Test Links Golf Club from the 1st tee/.test(await pg.evaluate(() => document.getElementById('view').textContent)), `preview shows the 1st from its tee (${n.Centre} m to the centre)`);
await pg.evaluate(() => ACT.gpsPreviewOff());
await open(1);
ok(await pg.evaluate(() => /not at the course yet/.test(document.getElementById('view').textContent)), 'Back to live returns to your real position');

// ---- Standing still: the wobble is averaged out
const st = await pg.evaluate(() => {
  const c = { lat: -35.21, lon: 149.11 }, off = (n, e) => ({ lat: c.lat + n / 111195, lon: c.lon + e / (111195 * Math.cos(c.lat * Math.PI / 180)) });
  const wob = [[4, -3], [-3, 4], [2, 3], [-4, -2], [3, -4], [-2, 2], [1, -1], [-3, -3]];
  let out = null, t0 = Date.now();
  wob.forEach(([n, e], i) => { const p = off(n, e); out = gpsSteady({ lat: p.lat, lon: p.lon, acc: 5, ts: t0 + i * 1000 }); });
  const err = Math.hypot((out.lat - c.lat) * 111195, (out.lon - c.lon) * 111195 * Math.cos(c.lat * Math.PI / 180));
  const walked = off(40, 0), after = gpsSteady({ lat: walked.lat, lon: walked.lon, acc: 5, ts: t0 + 9000 });
  return { err, steadyAcc: out.acc, reset: after.lat === walked.lat };
});
ok(st.err < 1.5 && st.steadyAcc < 3, `standing still, readings wobbling up to 5 m settle within ${st.err.toFixed(1)} m (shown as ±${st.steadyAcc.toFixed(1)} m)`);
ok(st.reset, 'walking on starts afresh, so the reading follows you');

// ---- Approximate location (Precise Location off)
await ctx.setGeolocation({ latitude: T.lat, longitude: T.lon, accuracy: 1500 });
await pg.waitForFunction(() => GPSS.pos && (GPSS.pos.rawAcc || GPSS.pos.acc) > 400, null, { timeout: 10000 });
await open(1);
ok(await pg.evaluate(() => /approximate/.test(document.getElementById('view').textContent) && /Precise Location/.test(document.getElementById('view').textContent)), 'if Precise Location is off, it explains how to turn it on');

// ---- Leaving the GPS tab stops using location
await pg.evaluate(() => { UI.holeMode = 'card'; render(); });
ok(await pg.evaluate(() => GPSS.watch === null), 'leaving the GPS tab stops using location (saves battery)');
ok(errors.length === 0, 'no page errors ' + errors.join(' | '));

await browser.close();
server.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
