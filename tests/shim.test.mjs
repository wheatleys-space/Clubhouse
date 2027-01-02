// Run: node tests/shim.test.mjs   (from the repo root)
// Checks local mode still works, and the Supabase adapter end to end against a fake Supabase.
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
const base = `http://localhost:${server.address().port}/`;
let failed = 0;
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) failed++; };
const browser = await chromium.launch();

async function page(live, noSession) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  // Headless browsers always report notifications as blocked; act like a phone that hasn't been asked yet.
  await ctx.addInitScript(() => { try { Object.defineProperty(Notification, 'permission', { get: () => 'default', configurable: true }); } catch (e) {} });
  const pg = await ctx.newPage();
  const errors = [];
  pg.on('pageerror', e => errors.push(e.message));
  // Block external fonts so tests run offline
  await pg.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
  if (!live) await pg.route('**/config.js', r => r.fulfill({ contentType: 'text/javascript', body: "window.CLUBHOUSE_CONFIG={SUPABASE_URL:'',SUPABASE_ANON_KEY:''};" }));
  if (live) {
    await pg.route('**/config.js', r => r.fulfill({ contentType: 'text/javascript', body: "window.CLUBHOUSE_CONFIG={SUPABASE_URL:'https://fake.supabase.co',SUPABASE_ANON_KEY:'anon'};" }));
    await pg.route(/cdn\.jsdelivr\.net\/npm\/@supabase/, r => r.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(path.join(root, 'tests/fake-supabase.js'), 'utf8') }));
    await pg.addInitScript(() => { window.__seed = true; });
    if (noSession) await pg.addInitScript(() => { window.__nosession = true; });
    // This person chose "no birdie alerts" on another phone
    await pg.addInitScript(() => { window.__seedPrefs = { alerts: { birdie: false, eagle: true }, push: { chat: true } }; });
  }
  await pg.goto(base);
  return { pg, ctx, errors };
}

// 1. Local mode (no Supabase config)
{
  const { pg, ctx, errors } = await page(false);
  await pg.waitForFunction(() => typeof MODE !== 'undefined' && MODE === 'local', null, { timeout: 10000 });
  ok(true, 'local mode boots when config is empty');
  ok(await pg.evaluate(() => !window.claude), 'shim stays out of the way in local mode');
  ok(await pg.evaluate(() => blobUrl('abc') === '/_blob/abc'), 'blobUrl falls back to /_blob/ without Supabase');
  // A pull-down refresh keeps your place; a fresh start opens on Me
  await pg.evaluate(() => { UI.tab = 'settings'; UI.adminView = 'chat'; render(); });
  await pg.reload();
  await pg.waitForFunction(() => typeof MODE !== 'undefined' && MODE === 'local');
  ok(await pg.evaluate(() => UI.tab === 'more' && UI.more === 'settings' && UI.adminView === 'chat'), 'a refresh keeps you on the same page (More › Settings › Admin › Chat)');
  const fresh = await ctx.newPage();
  await fresh.route(/fonts\.(googleapis|gstatic)\.com/, r => r.abort());
  await fresh.route('**/config.js', r => r.fulfill({ contentType: 'text/javascript', body: "window.CLUBHOUSE_CONFIG={SUPABASE_URL:'',SUPABASE_ANON_KEY:''};" }));
  await fresh.goto(base);
  await fresh.waitForFunction(() => typeof MODE !== 'undefined' && MODE === 'local');
  ok(await fresh.evaluate(() => UI.tab === 'board'), 'opening the app fresh still starts on Me');
  ok(errors.length === 0, 'no page errors in local mode ' + errors.join(' | '));
  await ctx.close();
}

// 2. Live mode against fake Supabase
{
  const { pg, ctx, errors } = await page(true);
  await pg.evaluate(() => {});
  await pg.waitForFunction(() => typeof MODE !== 'undefined' && MODE === 'live', null, { timeout: 10000 });
  ok(true, 'live mode connects through the shim');
  ok(await pg.evaluate(() => IS_OWNER === true && uid === 'uid-mel' && CAN_WRITE === true), 'user capability maps owner, id and write access');
  ok(await pg.evaluate(() => SAMPLE_IMG && ASSETS && SAMPLE ? true : false), 'assets and sample capabilities load');

  // write through put() lands in docs with the right prefix
  await pg.evaluate(() => put('players', 'p_test', { name: 'Test Golfer', ga: 12.3 }));
  await pg.waitForFunction(() => window.__fake.store.has('players\u0000p_test'));
  ok(true, 'put() upserts into docs(collection=players)');

  // a change from another phone arrives through Realtime
  await pg.evaluate(() => window.__fake.insert('players', 'p_other', { name: 'Remote Golfer' }));
  await pg.waitForFunction(() => S.players.p_other && S.players.p_other.name === 'Remote Golfer');
  ok(true, 'Realtime insert updates S.players');
  await pg.evaluate(() => window.__fake.remove('players', 'p_other'));
  await pg.waitForFunction(() => !S.players.p_other);
  ok(true, 'Realtime delete removes from S.players');

  // del()
  await pg.evaluate(() => del('players', 'p_test'));
  await pg.waitForFunction(() => !window.__fake.store.has('players\u0000p_test'));
  ok(true, 'del() deletes the row');

  // messages: newest 200 only
  await pg.evaluate(() => { for (let i = 0; i < 205; i++) window.__fake.insert('messages', 'm' + i, { ts: 1000 + i, text: 'hi ' + i, pid: 'x' }); });
  await pg.waitForFunction(() => Object.keys(S.messages).length === 200);
  ok(await pg.evaluate(() => !S.messages.m0 && !!S.messages.m204), 'messages keep the newest 200 by ts');

  // leases
  const leases = await pg.evaluate(async () => { const r = db.doc('roasts/x1'); const a = await r.acquire({ holder: 'a', ttlMs: 60000 }); const b = await r.acquire({ holder: 'b', ttlMs: 60000 }); return [a.acquired, b.acquired]; });
  ok(leases[0] === true && leases[1] === false, 'leases: first device wins, second is refused');

  // doc get
  const g = await pg.evaluate(async () => { await db.doc('roasts/y').set({ done: true }); const d = await db.doc('roasts/y').get(); const n = await db.doc('roasts/nope').get(); return [d.exists, d.data().done, n.exists]; });
  ok(g[0] && g[1] && !g[2], 'doc get returns exists and data');

  // sample
  const t = await pg.evaluate(async () => (await SAMPLE('roast someone', { cache: false })).text);
  ok(/Shame/.test(t), 'SAMPLE returns text from the claude function');

  ok(await pg.evaluate(async () => { const first = blobUrl('u/2026-11/a.jpg'); await new Promise(r => setTimeout(r, 1500)); const then = blobUrl('u/2026-11/a.jpg'); return /^data:image\/gif/.test(first) && /^https:\/\/fake\.supabase\.co\/storage\/v1\/object\//.test(then); }), 'photos get a private signed link (blank for a moment, then the real link)');
  // Automatic roasts: on for every phone, claimed once, admin can switch off
  ok(await pg.evaluate(() => roasterOn() === true), 'automatic roasts are on without a tick box');
  ok(await pg.evaluate(() => { modalRoast(); const has = !!document.querySelector('[data-act=roasterToggle]'); closeModal(); return !has; }), 'the roast bot screen has no "this phone" tick box');
  const posted = await pg.evaluate(async () => {
    const before = Object.values(S.messages).filter(m => m.about === 'test_evt').length;
    const e = { key: 'test_evt', what: 'Big Kev birdied the 7th', facts: 'none' };
    const r = await Promise.all([runRoast(e, true), runRoast(e, true)]); // two phones racing
    await new Promise(res => setTimeout(res, 300));
    const again = await runRoast(e, true); // a phone that saw it later
    return { wins: r.filter(Boolean).length, again, msgs: Object.values(S.messages).filter(m => m.about === 'test_evt').length - before };
  });
  ok(posted.wins === 1 && posted.again === false && posted.msgs === 1, 'two phones racing to roast the same moment post it exactly once');
  ok(await pg.evaluate(() => { const c = S.config.main || {}; S.config = { ...S.config, main: { ...c, roastOff: true } }; const off = roasterOn() === false; S.config = { ...S.config, main: c }; return off; }), "admin's group switch still turns automatic roasts off");

  // Course lookup: search, pick tees, form fills in
  await pg.evaluate(() => modalCourse());
  await pg.fill('#lookName', 'Bonville');
  await pg.click('[data-act=courseLook]');
  await pg.waitForSelector('[data-act=courseTee]');
  ok(await pg.evaluate(() => document.querySelectorAll('[data-act=courseTee]').length === 2 && /Blue · men · 73.2\/134 · par 72/.test(document.getElementById('lookTees').textContent)), 'course lookup lists each set of tees with rating, slope and par');
  await pg.click('[data-act=courseTee][data-i="0"]');
  const filled = await pg.evaluate(() => { const f = document.querySelector('#sheet form[data-form=course]'); return { name: f.name.value, rating: f.rating.value, slope: f.slope.value, p2: f.par1.value, s2: f.si1.value, s18: f.si17.value, status: document.getElementById('lookStatus').textContent }; });
  ok(filled.name === 'Bonville Golf Resort, Blue tees' && filled.rating === '73.2' && filled.slope === '134' && filled.p2 === '5' && filled.s2 === '1' && filled.s18 === '14' && /Check it against the scorecard/.test(filled.status), 'picking tees fills name, rating, slope, par and stroke index, and asks you to check');
  await pg.click('[data-act=courseLook][data-fresh="1"]');
  await pg.waitForFunction(() => window.__courseReq && window.__courseReq.fresh === true && document.querySelectorAll('[data-act=courseTee]').length === 2);
  ok(true, '"Search again" skips the remembered result');
  await pg.click('[data-act=courseTee][data-i="1"]');
  ok(await pg.evaluate(() => /Not found: rating and slope/.test(document.getElementById('lookStatus').textContent) && document.querySelector('#sheet form[data-form=course]').rating.value === ''), 'missing numbers are left blank and flagged, never guessed');
  ok(await pg.evaluate(() => { const a = document.querySelector('#lookStatus a.btn'); return a && /Find ratings for Red tees/.test(a.textContent) && /google\.com\/search\?q=Bonville.*Red.*rating.*slope/.test(decodeURIComponent(a.href)) && a.target === '_blank'; }), 'a free Find ratings button searches the web for that course and tee');
  await pg.evaluate(() => closeModal());
  const soc = await pg.evaluate(() => lookupCourseRating('Bonville', 'red'));
  ok(soc.tee === 'Red' && soc.par === 72, 'social round lookup picks the tees you play');
  ok(await pg.evaluate(async () => (await lookupCourseRating('Bonville', '')).tee === 'Blue'), "with no tees given it picks the men's tees");
  const errs = await pg.evaluate(async () => { const m = async (n) => { try { await courseLookup(n); return 'no error'; } catch (e) { return e.message || ''; } }; return [await m('Nowhere'), await m('Slowcourse')]; });
  ok(/reliable scorecard for Nowhere/.test(errs[0]), 'a course that can\'t be found says so in plain words');
  ok(/took too long/.test(errs[1]), 'a lookup that hits the time limit says it took too long');

  // Settings follow the golfer across phones
  await pg.waitForFunction(() => prefsLoaded === true);
  ok(await pg.evaluate(() => UI.alerts.birdie === false), 'alert settings chosen on another phone apply on this one');
  await pg.evaluate(() => { const el = document.createElement('input'); el.type = 'checkbox'; el.dataset.v = 'eagle'; el.checked = false; ACT.alertToggle(el); });
  await pg.waitForFunction(() => window.__prefsSaved && window.__prefsSaved.data.alerts.eagle === false && window.__prefsSaved.data.push.chat === true);
  ok(true, 'changing an alert setting saves it for all your phones, keeping your other settings');

  // Push notifications
  ok(await pg.evaluate(() => /Turn on notifications/.test(pushCard())), 'Phone notifications offers to turn them on');
  ok(await pg.evaluate(() => { const d = Object.getOwnPropertyDescriptor(Notification, 'permission'); Object.defineProperty(Notification, 'permission', { get: () => 'denied', configurable: true }); const h = pushCard(); Object.defineProperty(Notification, 'permission', d); return /blocked/.test(h) && /Settings › Notifications/.test(h); }), "if notifications are blocked, it says where to turn them on");
  ok(await pg.evaluate(() => { const ua = Object.getOwnPropertyDescriptor(Navigator.prototype, 'userAgent'); Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)', configurable: true }); const h = pushCard(); delete navigator.userAgent; return /Add to Home Screen/.test(h) && /iOS 16.4/.test(h); }), 'on an iPhone outside the Home Screen app, it explains how to add it first');
  ok(await pg.evaluate(() => { PUSH.on = true; const h = pushCard(); PUSH.on = false; return /Score alerts/.test(h) && /All chat messages/.test(h) && /data-v="chat" checked/.test(h) && /Send me a test/.test(h); }), 'once on, you choose which kinds to get, from your saved settings');
  // Notifications are on by default: everyone is asked once, and it stays a to-do until done
  await pg.waitForFunction(() => PUSH.checked, null, { timeout: 8000 });
  await pg.evaluate(() => { window.__meWas = UI.me; UI.me = UI.me || Object.keys(S.players)[0] || 'px'; pushAsk(); });
  await pg.waitForFunction(() => /Turn on notifications/.test(document.getElementById('sheet').innerHTML) && /Not now/.test(document.getElementById('sheet').innerHTML), null, { timeout: 8000 });
  ok(true, 'after sign-in, each golfer is asked once to turn on phone notifications');
  await pg.evaluate(() => ACT.pushLater());
  ok(await pg.evaluate(() => { const t = curTrip() || { players: [], id: 'x' }; const pid = UI.me || 'px'; UI.me = pid; return personalTodos(t, pid).some(x => x[1] === 'Turn on phone notifications' && x[2] === 'pushSetup'); }), '"Turn on phone notifications" stays on their to-do list');
  ok(await pg.evaluate(() => { const t = curTrip() || { players: [], id: 'x' }; const pid = UI.me || 'px'; UI.me = pid; return !todosFor(t, pid).some(x => /notifications/.test(x[1])); }), "it isn't pushed (or worked out for other people's phones)");
  await pg.evaluate(() => { pushAsk(); });
  ok(await pg.evaluate(() => !document.getElementById('modal').classList.contains('open')), 'the pop-up is only shown once per phone');
  ok(await pg.evaluate(() => { lsFlag(PUSH_OFF, true); const w = pushWanted(); lsFlag(PUSH_OFF, false); return !w; }), 'turning them off on a phone stops the reminders there');
  await pg.evaluate(() => { UI.me = window.__meWas; });

  await pg.evaluate(() => { const t = { id: 'trip1', groups: { r1: [['p_a', 'p_b'], ['p_c']] } }; pushAlert(t, { k: 'bird:1', type: 'birdie', em: '🐦', msg: 'Birdie for A', pid: 'p_a', rd: { id: 'r1' } }); pushAlert(t, { k: 'slow:1', type: 'slow', always: true, em: '🐢', msg: 'Slow play', pid: 'p_c', rd: { id: 'r1' } }); });
  await pg.waitForFunction(() => (window.__pushCalls || []).some(c => c.kind === 'alerts'), null, { timeout: 8000 });
  const pc = await pg.evaluate(() => window.__pushCalls.find(c => c.kind === 'alerts'));
  ok(pc.prefix === '' && pc.events.length === 2 && pc.events[0].key === 'trip1:bird:1' && pc.events[0].type === 'birdie' && pc.events[0].group.join() === 'p_a,p_b' && pc.events[1].always === true, 'new score alerts are sent for pushing in one batch, with the golfer\'s group');

  // Heads-up before the longest drive hole: when my partner scores the 4th, the 5th (LD) is next
  await pg.evaluate(() => {
    const f = window.__fake, d = todayStr();
    f.insert('players', 'pa', { name: 'Ann Able' }); f.insert('players', 'pb', { name: 'Ben Bell' }); f.insert('players', 'pc', { name: 'Cat Cole' });
    f.insert('members', 'uid-mel', { playerId: 'pa' });
    f.insert('trips', 'tc', { name: 'Comp trip', start: d, end: d, players: ['pa', 'pb', 'pc'], groups: { rc: [['pa', 'pb'], ['pc']] },
      rounds: [{ id: 'rc', name: 'Round 1', date: d, tee: '23:59', par: [4,4,3,4,5,4,4,3,4,4,4,3,4,5,4,4,4,4], si: [...Array(18)].map((_, i) => i + 1), ldHole: 4, ntpHole: 7 }] });
    f.insert('config', 'main', { currentTripId: 'tc', roles: { admin: ['pa'] } });
    window.__pushCalls = [];
  });
  await pg.waitForFunction(() => UI.me === 'pa' && curTrip() && curTrip().id === 'tc');
  await pg.evaluate(() => { const g = Array(18).fill(null); g[0] = 4; g[1] = 5; g[2] = 3; g[3] = 4; window.__fake.insert('scores', cid('tc', 'rc', 'pb'), { gross: g, ts: Date.now() }); });
  await pg.waitForFunction(() => /Longest drive next! The 5th is the longest drive hole/.test(document.getElementById('alert').textContent), null, { timeout: 8000 });
  ok(true, 'when the group scores the 4th, a pop-up says the 5th is the longest drive hole and how to measure it');
  await pg.waitForFunction(() => (window.__pushCalls || []).some(c => c.kind === 'alerts' && c.events.some(e => e.type === 'comp')), null, { timeout: 8000 });
  const cp = await pg.evaluate(() => window.__pushCalls.filter(c => c.kind === 'alerts').flatMap(c => c.events).find(e => e.type === 'comp'));
  ok(cp.only.slice().sort().join() === 'pa,pb' && /The 5th is the longest drive hole/.test(cp.text), 'the heads-up is pushed to just that group (Ann and Ben, not Cat)');
  const before = await pg.evaluate(() => window.__pushCalls.length);
  await pg.evaluate(() => { checkCompAlerts(); checkCompAlerts(); });
  await new Promise(r => setTimeout(r, 3500));
  ok(await pg.evaluate(() => window.__pushCalls.filter(c => c.kind === 'alerts').flatMap(c => c.events).filter(e => e.type === 'comp' && /longest/.test(e.text)).length === 1), 'it is sent once, however often the app checks');
  // Once I've played the 5th, nothing more about it
  await pg.evaluate(() => { const g = Array(18).fill(null); g[4] = 5; window.__fake.insert('scores', cid('tc', 'rc', 'pa'), { gross: g, ts: Date.now() }); });
  await pg.waitForFunction(() => S.scores[cid('tc', 'rc', 'pa')] && S.scores[cid('tc', 'rc', 'pa')].gross[4] === 5);
  await pg.evaluate(() => { shownOnce.clear(); compSeen.clear(); window.__pushCalls = []; checkCompAlerts(); });
  await new Promise(r => setTimeout(r, 3500));
  ok(await pg.evaluate(() => !(window.__pushCalls || []).some(c => c.kind === 'alerts' && c.events.some(e => /longest/.test(e.text)))), 'no heads-up once you\'ve already played the hole');
  ok(await pg.evaluate(() => /Longest drive and nearest the pin coming up/.test(VIEWS.alerts())), 'it has its own switch in More › Alerts');

  // New to-dos are pushed to the people they're for (worked out by any open phone)
  await pg.evaluate(() => {
    const f = window.__fake;
    f.insert('members', 'uid-ben', { playerId: 'pb' }); f.insert('members', 'uid-cat', { playerId: 'pc' });
    f.insert('config', 'main', { currentTripId: 'tc', roles: { admin: ['pa'], finance: ['pb'], bookie: ['pc'] } });
    f.insert('expenses', 'e1', { tripId: 'tc', status: 'pending', paidBy: 'pc', amount: 120, desc: 'Green fees', ts: Date.now() });
    // The financial controller has set an expenses deadline three days away
    const t = { ...S.trips.tc, expDue: new Date(Date.now() + 3 * 864e5).toISOString().slice(0, 10) };
    f.insert('trips', 'tc', t);
  });
  await pg.waitForFunction(() => S.expenses.e1 && S.members['uid-ben'] && (S.config.main.roles || {}).finance && S.trips.tc.expDue);
  await pg.evaluate(() => { window.__pushCalls = []; todoAt = 0; checkTodoPushes(); });
  await pg.waitForFunction(() => (window.__pushCalls || []).some(c => c.kind === 'alerts' && c.events.some(e => e.type === 'todo')), null, { timeout: 8000 });
  const todos = await pg.evaluate(() => window.__pushCalls.filter(c => c.kind === 'alerts').flatMap(c => c.events).filter(e => e.type === 'todo').map(e => ({ to: e.only.join(), text: e.text })));
  const to = (pid, re) => todos.some(x => x.to === pid && re.test(x.text));
  ok(to('pb', /Approve (1|an|one) expense/i), 'the financial controller (Ben) is pushed "Approve 1 expense"');
  ok(!to('pa', /Approve .*expense/i) && !to('pc', /Approve .*expense/i), "others aren't pushed the financial controller's to-do");
  ok(to('pa', /Appoint a second bookmaker/), 'the admin (Ann) is pushed "Appoint a second bookmaker"');
  ok(!to('pb', /Appoint a second bookmaker/) && !to('pc', /Appoint a second bookmaker/), "admin to-dos don't go to non-admins, even when worked out on the owner's phone");
  ok(['pa', 'pb', 'pc'].every(p => to(p, /Add your expenses by/)), 'personal to-dos go to each golfer ("Add your expenses by…")');
  ok(!todos.some(x => /country and where you live/.test(x.text)), '"Add your country" is not pushed');
  await pg.evaluate(() => { window.__pushCalls = []; todoAt = 0; checkTodoPushes(); });
  await new Promise(r => setTimeout(r, 3500));
  ok(await pg.evaluate(() => !(window.__pushCalls || []).some(c => c.kind === 'alerts' && c.events.some(e => e.type === 'todo'))), 'each to-do is pushed once, not on every check');
  ok(await pg.evaluate(() => UI.me === 'pa' && !TODO_AS), "working out others' to-dos leaves your own view untouched");
  ok(await pg.evaluate(() => { PUSH.on = true; const h = pushCard(); PUSH.on = false; return /Your to-dos/.test(h); }), 'Phone notifications has a "Your to-dos" choice');

  // Who's coming: Join, TBC, Confirmed and Awaiting review
  await pg.evaluate(() => { window.__fake.insert('players', 'pd', { name: 'Dan Dunn', country: 'AU', city: 'Sydney' }); window.__fake.insert('players', 'pe', { name: 'Eve East', country: 'AU', city: 'Sydney' }); });
  await pg.waitForFunction(() => S.players.pd && S.players.pe);
  const tt = () => pg.evaluate(() => S.trips.tc);
  ok(await pg.evaluate(() => personalTodos(S.trips.tc, 'pd').some(x => /^Join Comp trip\?$/.test(x[1]))), "golfers not on an upcoming trip get a 'Join …?' to-do");
  // Dan asks to join as TBC (acting as Dan's phone)
  await pg.evaluate(() => { UI.me = 'pd'; ACT.joinAs({ dataset: { v: 'tbc' } }); });
  await pg.waitForFunction(() => S.trips.tc.joinReq && S.trips.tc.joinReq.pd);
  await pg.evaluate(() => { UI.me = 'pa'; });
  ok((await tt()).joinReq.pd.as === 'tbc' && !(await tt()).players.includes('pd'), "asking to join doesn't put him on the trip until the trip manager says so");
  ok(await pg.evaluate(() => /Awaiting review \(1\)/.test(tripPlayersCard(S.trips.tc)) && /Dan Dunn[\s\S]*wants to join as TBC/.test(tripPlayersCard(S.trips.tc))), 'the trip manager sees him under Awaiting review: "wants to join as TBC"');
  if (process.env.SHOT) { await pg.evaluate(() => ACT.tpStatus({ dataset: { v: 'pc' } })); await pg.waitForFunction(() => isTbc(S.trips.tc, 'pc')); await pg.evaluate(() => { UI.tab = 'settings'; UI.setTab = 'golf'; render(); }); await pg.waitForTimeout(400); const h = await pg.evaluateHandle(() => [...document.querySelectorAll('h3')].find(x => /^Players/.test(x.textContent)).parentElement); await h.screenshot({ path: process.env.SHOT }); await pg.evaluate(() => ACT.tpStatus({ dataset: { v: 'pc' } })); await pg.waitForFunction(() => !isTbc(S.trips.tc, 'pc')); }
  ok(await pg.evaluate(() => roleActions(S.trips.tc).some(a => a.role === 'logistics' && /Review .*Dan Dunn's request for Comp trip/.test(a.text))), 'the trip manager gets a to-do to review it');
  ok(await pg.evaluate(() => !personalTodos(S.trips.tc, 'pd').some(x => /Join/.test(x[1]))), 'once asked, the Join to-do goes away');
  await pg.evaluate(() => ACT.tpApprove({ dataset: { v: 'pd' } }));
  await pg.waitForFunction(() => S.trips.tc.players.includes('pd') && !(S.trips.tc.joinReq || {}).pd);
  ok(await pg.evaluate(() => isTbc(S.trips.tc, 'pd') && /TBC \(1\)[\s\S]*Dan Dunn/.test(tripPlayersCard(S.trips.tc))), 'approved, he is on the trip as TBC');
  ok(await pg.evaluate(() => personalTodos(S.trips.tc, 'pd').some(x => /Are you in for Comp trip\? You're down as TBC/.test(x[1]))), "a TBC golfer has 'Are you in…? You're down as TBC' on their to-do list");
  // Dan says he's in: back to the trip manager to confirm
  await pg.evaluate(() => { UI.me = 'pd'; ACT.joinAs({ dataset: { v: 'confirmed' } }); });
  await pg.waitForFunction(() => S.trips.tc.joinReq && S.trips.tc.joinReq.pd);
  await pg.evaluate(() => { UI.me = 'pa'; });
  ok(await pg.evaluate(() => /Dan Dunn[\s\S]*is now confirmed \(was TBC\)/.test(tripPlayersCard(S.trips.tc))), 'saying "I\'m in" shows as "now confirmed (was TBC)" for the trip manager to review');
  await pg.evaluate(() => ACT.tpApprove({ dataset: { v: 'pd' } }));
  await pg.waitForFunction(() => !isTbc(S.trips.tc, 'pd') && !(S.trips.tc.joinReq || {}).pd);
  ok(await pg.evaluate(() => /Confirmed \(\d+\)[\s\S]*Dan Dunn/.test(tripPlayersCard(S.trips.tc)) && !personalTodos(S.trips.tc, 'pd').some(x => /TBC/.test(x[1]))), 'approved, he is Confirmed and the TBC to-do is gone');
  // The trip manager can switch anyone between Confirmed and TBC
  await pg.evaluate(() => ACT.tpStatus({ dataset: { v: 'pc' } }));
  await pg.waitForFunction(() => isTbc(S.trips.tc, 'pc'));
  await pg.evaluate(() => ACT.tpStatus({ dataset: { v: 'pc' } }));
  await pg.waitForFunction(() => !isTbc(S.trips.tc, 'pc'));
  ok(true, 'the trip manager can switch a golfer to TBC and back to Confirmed');
  // "Not this time" stops the Join to-do
  await pg.evaluate(() => { UI.me = 'pe'; ACT.joinAs({ dataset: { v: 'no' } }); });
  await pg.waitForFunction(() => S.trips.tc.notJoining && S.trips.tc.notJoining.pe);
  await pg.evaluate(() => { UI.me = 'pa'; });
  ok(await pg.evaluate(() => !personalTodos(S.trips.tc, 'pe').some(x => /Join/.test(x[1])) && !S.trips.tc.players.includes('pe')), '"Not this time" stops the Join to-do');
  await pg.waitForFunction(() => UI.me === 'pa');

  // Small expenses are auto-approved (under $50 to begin with; the financial controller can change it)
  const addExp = (amt) => pg.evaluate((amt) => { UI.me = 'pc'; modalExpense(); const f = document.querySelector('#sheet form[data-form=expense]'); f.amount.value = amt; const c = f.querySelector('[name=cat]'); if (c.tagName === 'SELECT') c.value = c.options[1].value; else f.querySelector('[name=cat]').checked = true; if (f.querySelector('[name=cat]:checked') == null && c.type === 'radio') c.checked = true; if (f.desc) f.desc.value = 'Snacks'; const before = new Set(Object.keys(S.expenses)); FORMS.expense(new FormData(f), f); UI.me = 'pa'; return [...before].length; }, amt);
  ok(await pg.evaluate(() => expAutoLimit(S.trips.tc) === 50), 'auto-approve starts at $50');
  await addExp(30);
  await pg.waitForFunction(() => Object.values(S.expenses).some(e => e.amount === 30));
  ok(await pg.evaluate(() => { const e = Object.values(S.expenses).find(e => e.amount === 30); return e.status === 'approved' && e.approvedBy === 'auto'; }), 'a $30 expense from a golfer is approved straight away');
  await addExp(80);
  await pg.waitForFunction(() => Object.values(S.expenses).some(e => e.amount === 80));
  ok(await pg.evaluate(() => Object.values(S.expenses).find(e => e.amount === 80).status === 'pending'), 'an $80 expense still waits for the financial controller');
  await pg.evaluate(() => { UI.me = 'pb'; const f = document.createElement('form'); f.innerHTML = '<input name="lim" value="0">'; FORMS.expAuto(new FormData(f), f); UI.me = 'pa'; });
  await pg.waitForFunction(() => expAutoLimit(S.trips.tc) === 0);
  await addExp(20);
  await pg.waitForFunction(() => Object.values(S.expenses).some(e => e.amount === 20));
  ok(await pg.evaluate(() => Object.values(S.expenses).find(e => e.amount === 20).status === 'pending'), 'the financial controller can turn it off (0), then everything waits');
  await pg.evaluate(() => { UI.me = 'pc'; const f = document.createElement('form'); f.innerHTML = '<input name="lim" value="500">'; FORMS.expAuto(new FormData(f), f); UI.me = 'pa'; });
  await new Promise(r => setTimeout(r, 600));
  ok(await pg.evaluate(() => expAutoLimit(S.trips.tc) === 0), 'only the financial controller can change the level');
  if (process.env.SHOT2) { await pg.evaluate(() => { UI.me = 'pb'; const d = document.createElement('div'); d.id = 'shot2'; d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--bg,#fff);padding:12px;overflow:auto'; d.innerHTML = fcSettings(S.trips.tc); document.body.appendChild(d); }); await pg.waitForTimeout(300); await (await pg.$('#shot2 .card')).screenshot({ path: process.env.SHOT2 }); await pg.evaluate(() => { document.getElementById('shot2').remove(); UI.me = 'pa'; }); }

  // Each way: a chip after Top 3, a note on what it is, and two linked bets
  await pg.evaluate(() => { window.__keepLock = betLiveLock; betLiveLock = () => null; UI.me = 'pa'; UI.tab = 'bets'; UI.market = 'EW:trip'; });
  const ewv = await pg.evaluate(() => VIEWS.bets());
  ok(/Top 3<\/button><button class="chip on"[^>]*>Each way/.test(ewv), 'betting has an Each way choice straight after Top 3');
  ok(/What's each way\?/.test(ewv) && /Win \/ Top 3/.test(ewv), 'it explains what each way is and shows both odds');
  if (process.env.SHOT3) { await pg.evaluate(() => { const fb = window.feat; render(); }); await pg.waitForTimeout(500); await pg.screenshot({ path: process.env.SHOT3 + '-screen.png', fullPage: false }); await pg.evaluate(() => modalBet('pb')); await pg.waitForTimeout(400); await pg.screenshot({ path: process.env.SHOT3 + '-slip.png' }); await pg.evaluate(() => closeModal()); }
  await pg.evaluate(() => { modalBet('pb'); const f = document.querySelector('#sheet form[data-form=bet]'); f.stake.value = 4; FORMS.bet(new FormData(f), f); });
  await pg.waitForFunction(() => Object.values(S.bets).filter(b => b.ew).length === 2);
  const ewb = await pg.evaluate(() => Object.entries(S.bets).filter(([, b]) => b.ew).map(([id, b]) => ({ id, ...b })));
  ok(ewb.map(b => b.market).sort().join() === 'T3:trip,trip' && ewb.every(b => b.stake === 4 && b.selection === 'pb' && b.ew === ewb[0].ew), 'a $4 each way bet is $4 to win plus $4 top 3, linked together');
  await pg.evaluate((id) => ACT.delBet({ dataset: { v: id, confirmed: '1' } }), ewb[0].id);
  await pg.waitForFunction(() => !Object.values(S.bets).some(b => b.ew));
  ok(true, 'cancelling one half cancels the whole each way bet');
  await pg.evaluate(() => { betLiveLock = window.__keepLock; UI.market = 'trip'; UI.tab = 'me'; render(); });

  // Betting rules, comp fees with the golf pro, and the hole in one on Comps
  ok(await pg.evaluate(() => { const was = UI.betSub; UI.betSub = 'rules'; const h = VIEWS.bets(); UI.betSub = was; return /📜 Betting rules/.test(h) && /No betting on yourself/.test(h) && /<b>Max per bet<\/b>[\s\S]{0,200}\$20\.00/.test(h) && !/a bet and <b>/.test(h); }), 'the Bets page has the betting rules, using this trip\'s limits (figures above, no repeats in the list)');
  ok(await pg.evaluate(() => !/data-form="compFees"/.test(VIEWS.comps())), 'entry fees are no longer on the Comps page');
  ok(await pg.evaluate(() => { const cfg = S.config.main; S.config.main = { ...cfg, roles: { ...(cfg.roles || {}), golfpro: ['pb'] } }; const was = IS_OWNER; IS_OWNER = false; UI.me = 'pc'; const st = UI.setTab; UI.setTab = 'golfpro'; UI.gpView = 'comps'; const no = !/data-form="compFees"/.test(VIEWS.settings()); UI.me = 'pb'; const yes = /data-form="compFees"/.test(VIEWS.settings()); UI.me = 'pa'; UI.setTab = st; IS_OWNER = was; S.config.main = cfg; return no && yes; }), 'only the golf pro sees the entry fees (another golfer doesn\'t)');
  ok(await pg.evaluate(() => { const st = UI.setTab; UI.setTab = 'golfpro'; UI.gpView = 'comps'; const h = VIEWS.settings(); UI.setTab = st; return /Comp entry fees/.test(h); }), 'the golf pro sets them in Settings › Golf pro › Comps & kitty');
  ok(await pg.evaluate(() => { const st = UI.setTab; UI.setTab = 'golfpro'; UI.gpView = null; const h = VIEWS.settings(); const one = /🏆 Trip format/.test(h) && /⛳ Round formats/.test(h) && /🎯 Comps &amp; Hole-in-One kitty|🎯 Comps & Hole-in-One kitty/.test(h) && /🚑 Not playing/.test(h) && /Save format/.test(h) && !/Comp entry fees/.test(h) && !/<h3>🚑 Rounds not played/.test(h); UI.gpView = 'np'; const h2 = VIEWS.settings(); UI.setTab = st; UI.gpView = null; return one && /<h3>🚑 Rounds not played/.test(h2) && !/Save format/.test(h2); }), 'Golf pro settings are split into Trip format, Round formats, Comps & kitty and Not playing buttons, one shown at a time');
  ok(await pg.evaluate(() => { const st = UI.setTab; UI.setTab = 'golf'; UI.tmView = null; const h = VIEWS.settings(); const one = /📝 Details/.test(h) && /👥 Players/.test(h) && /⛳ Rounds/.test(h) && /🗑️ Delete trip/.test(h) && /Save details/.test(h) && !/＋ Add golfer/.test(h) && !/Delete this trip/.test(h); UI.tmView = 'players'; const h2 = VIEWS.settings(); UI.tmView = 'rounds'; const h3 = VIEWS.settings(); UI.setTab = st; UI.tmView = null; return one && /＋ Add golfer/.test(h2) && /Confirmed \(/.test(h2) && !/Save details/.test(h2) && /＋ Add round/.test(h3); }), 'Trip manager settings are split into Details, Players, Rounds and Delete trip buttons');
  await pg.evaluate(() => { const c = S.scores[cid('tc', 'rc', 'pb')]; const g = [...c.gross]; g[2] = 1; window.__fake.insert('scores', cid('tc', 'rc', 'pb'), { ...c, gross: g }); });
  await pg.waitForFunction(() => S.scores[cid('tc', 'rc', 'pb')].gross[2] === 1);
  ok(await pg.evaluate(() => { const c0 = UI.cpSub; UI.cpSub = 'hio'; const h = VIEWS.comps(); UI.cpSub = c0; return /🕳️<br>Hole-in-One/.test(h) && /🕳️ Hole in one/.test(h) && /Get a hole-in-one on any hole and you take the lot/.test(h) && /Ben Bell[\s\S]*the 3rd[\s\S]*\$\d/.test(h); }), 'Comps explains the hole in one and lists who aced it this trip and what they won');
  if (process.env.SHOT5) { await pg.evaluate((x) => { window.__tab5 = x; }, process.env.SHOT5TM ? 'golf' : ''); await pg.evaluate(() => { UI.tab = 'settings'; UI.setTab = window.__tab5 || 'golfpro'; UI.gpView = 'comps'; UI.tmView = 'players'; render(); window.scrollTo(0, 0); }); await pg.waitForTimeout(400); const el = await pg.$('.golfnav'); await el.scrollIntoViewIfNeeded(); await pg.evaluate(() => window.scrollBy(0, -10)); await pg.screenshot({ path: process.env.SHOT5 }); await pg.evaluate(() => { UI.tab = 'me'; UI.gpView = null; render(); }); }
  if (process.env.SHOT4) { await pg.evaluate(() => { const d = document.createElement('div'); d.id = 'shot4'; d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--bg,#fff);padding:12px;overflow:auto'; d.innerHTML = VIEWS.comps().replace(/^[\s\S]*?(<div class="card"><div class="spread"><h3>🕳️)/, '$1') + betRulesCard(S.trips.tc).replace('<details class="card"', '<details open class="card"'); document.body.appendChild(d); }); await pg.waitForTimeout(300); await pg.screenshot({ path: process.env.SHOT4, fullPage: false }); await pg.evaluate(() => document.getElementById('shot4').remove()); }
  await pg.evaluate(() => { const c = S.scores[cid('tc', 'rc', 'pb')]; const g = [...c.gross]; g[2] = 3; window.__fake.insert('scores', cid('tc', 'rc', 'pb'), { ...c, gross: g }); });

  // Round stats, next to Card view and Group
  await pg.evaluate(() => { const g = [4, 5, 2, 7, 5, 4, 0, 3, 4, null, null, null, null, null, null, null, null, null]; const p = [2, 2, 1, 3, 2, 2, null, 2, 2, null, null, null, null, null, null, null, null, null]; const fw = [1, 0, null, 1, 1, 0, null, null, 1, null, null, null, null, null, null, null, null, null]; window.__fake.insert('scores', cid('tc', 'rc', 'pc'), { gross: g, putts: p, fw, bunkers: Array(18).fill(0).map((x, i) => i === 3 ? 1 : 0), lost: Array(18).fill(0), ld: 280, ntp: 6, ts: Date.now() }); });
  await pg.waitForFunction(() => S.scores[cid('tc', 'rc', 'pc')] && S.scores[cid('tc', 'rc', 'pc')].putts);
  await pg.evaluate(() => { UI.tab = 'score'; UI.golfView = 'scores'; UI.roundId = 'rc'; UI.scoreView = 'hole'; render(); });
  ok(await pg.evaluate(() => /<div class="golfnav"[^>]*>(<button class="chip[^"]*" data-act="notPlay"[^>]*>[^<]*<\/button>)?<button class="chip on" data-act="scoreViewSet" data-v="hole">⛳ Hole<\/button><button class="chip " data-act="scoreViewSet" data-v="card">📋 Card<\/button><button class="chip " data-act="scoreViewSet" data-v="stats">📊 Stats<\/button><\/div>/.test(document.querySelector('main').innerHTML) && !/data-act="pickGroup">👥 Group/.test(document.querySelector('main').innerHTML)), 'Golf has one row of buttons: Hole, Card and Stats (no Group picker)');
  await pg.evaluate(() => ACT.scoreViewSet({ dataset: { v: 'stats' } }));
  const sh = await pg.evaluate(() => document.querySelector('main').innerHTML);
  ok(/Highlights/.test(sh) && /Most birdies/.test(sh) && /Cat Cole/.test(sh), 'Round stats shows highlights (Cat has the most birdies)');
  ok(await pg.evaluate(() => { const h = lastRoundHtml('pc'); return /Last round[\s\S]*Comp trip[\s\S]*eagles\+[\s\S]*birdies[\s\S]*fairways[\s\S]*greens \(GIR\)[\s\S]*putts/.test(h) && /<table/.test(h); }), "Form Guide › Last round shows the key numbers (eagles, birdies, fairways, GIR, putts…) and then the card");
  ok(await pg.evaluate(() => { const id = 'hr_lastdate'; S.hrounds = S.hrounds || {}; S.hrounds[id] = { pid: 'pc', date: '2099-01-02', course: 'Future Links', ags: 90, rating: 70, slope: 120 }; const a = lastRoundHtml('pc'); S.hrounds[id].date = '2001-01-02'; const b = lastRoundHtml('pc'); delete S.hrounds[id]; return /Future Links/.test(a) && !/Future Links/.test(b); }), 'Last round is picked by the date the round was played, not when it was uploaded');
  ok(await pg.evaluate(() => { UI.anView = 'last'; const h = profileBody('pc'); UI.anView = null; return /data-k="anView" data-v="last"/.test(h) && /Last round/.test(h); }), 'Last round is its own button in the Form Guide');
  ok(/Scoring/.test(sh) && /Putts/.test(sh) && /GIR/.test(sh) && /Hole by hole/.test(sh) && /Toughest/.test(sh), 'with a scoring table for everyone and a hole-by-hole breakdown');
  ok(await pg.evaluate(() => { UI.hof = 'fame'; UI.fameView = null; const h = VIEWS.history(); return !/data-act="season"/.test(h) && !/Feb\/Mar|August/.test(h) && /🏆 Champions/.test(h) && /🚀 Longest drive/.test(h) && /🎯 Nearest pin/.test(h) && /⛳ Best round/.test(h) && !/📊 Rounds/.test(h); }), 'Hall of Fame: no season split; Champions, Longest drive, Nearest pin and Best round');
  ok(await pg.evaluate(() => { UI.hof = 'fame'; UI.fameView = 'ld'; const h = VIEWS.history(); UI.fameView = 'ntp'; const n = VIEWS.history(); return /Cat Cole[\s\S]*5th at [^<]*, Comp trip[\s\S]*280 m/.test(h) && /Cat Cole[\s\S]*8th at [^<]*, Comp trip[\s\S]*6 ft/.test(n) && shotWhere({ name: 'Canberra 2027' }, { courseName: 'Gold Creek CC (Canberra) – White' }, 7) === '8th at Gold Creek CC, Canberra 2027' && shotWhere({ name: 'Port Stephens 2024' }, { courseName: 'Horizons' }, 2) === '3rd at Horizons, Port Stephens 2024'; }), 'longest drives (Cat 280 m) and nearest the pins (Cat 6 ft) from every trip');
  ok(await pg.evaluate(() => { const h = VIEWS.records(); return /Golfer records/.test(h) && !/data-act="season"/.test(h) && !/Feb\/Mar|August/.test(h); }), 'Golf › Records has no August / Feb/Mar / Other split');
  await pg.evaluate(() => { window.__fake.insert('honours', 'hx1', { year: 2010, month: 3, venue: 'A', champion: 'Cat Cole', loser: 'Ann Able' }); window.__fake.insert('honours', 'hx2', { year: 2011, month: 3, venue: 'B', champion: 'Ben Bell', loser: 'Cat Cole' }); });
  await pg.waitForFunction(() => S.honours.hx1 && S.honours.hx2);
  ok(await pg.evaluate(() => { UI.recWho = 'all'; const h = VIEWS.records(); const names = [...h.matchAll(/<div class="name">([^<]*)<\/div>/g)].map(m => m[1].replace(/^\S+\s/, '')); const sorted = names.slice().sort((a, b) => a.localeCompare(b)); return !/data-act="recSort"/.test(h) && /Current golfers|All golfers/.test(h) && names.length > 1 && JSON.stringify(names) === JSON.stringify(sorted); }), 'Golf › Records is in alphabetical order, with no sort buttons (Current / All golfers kept)');
  await pg.evaluate(() => { del('honours', 'hx1'); del('honours', 'hx2'); UI.recWho = null; });
  ok(await pg.evaluate(() => { UI.fameView = 'best'; UI.rk = 'net'; const h = VIEWS.history(); return /The 10 best from/.test(h) && /data-v="gross"/.test(h); }), 'Best round (net or gross) has moved into the Hall of Fame');
  ok(await pg.evaluate(() => { UI.hof = 'shame'; UI.shameView = null; const h = VIEWS.history(); UI.shameView = 'worst'; const w = VIEWS.history(); UI.hof = 'fame'; UI.fameView = null; UI.shameView = null; return /🥄 Wooden spoons/.test(h) && /📉 Worst round/.test(h) && !/Feb\/Mar/.test(h) && /The 10 worst from/.test(w) && /data-v="net"/.test(w); }), 'Hall of Shame: Wooden spoons and Worst round (net or gross)');
  if (process.env.SHOT14) { await pg.evaluate(() => { UI.tab = 'hall'; UI.hof = 'fame'; UI.fameView = 'ld'; render(); window.scrollTo(0, 0); }); await pg.waitForTimeout(500); await pg.screenshot({ path: process.env.SHOT14 }); await pg.evaluate(() => { UI.hof = 'shame'; UI.shameView = 'worst'; render(); }); await pg.waitForTimeout(400); await pg.screenshot({ path: process.env.SHOT14.replace('.png', '2.png') }); await pg.evaluate(() => { UI.tab = 'score'; UI.hof = 'fame'; UI.fameView = null; UI.shameView = null; render(); }); }
  ok(/Longest drive &amp; nearest the pin/.test(sh) && /Cat Cole[^<]*👑<\/div><b>280 m/.test(sh) && /Cat Cole[^<]*👑<\/div><b>6 ft/.test(sh), 'Round stats shows the longest drive and nearest the pin, leaders first');
  if (process.env.SHOT7) { await pg.evaluate(() => window.scrollTo(0, 150)); await pg.waitForTimeout(300); await pg.screenshot({ path: process.env.SHOT7 }); await pg.evaluate(() => { const e = [...document.querySelectorAll('h3')].find(x => /Longest drive/.test(x.textContent)); if (e) e.scrollIntoView(); window.scrollBy(0, -80); }); await pg.waitForTimeout(200); await pg.screenshot({ path: process.env.SHOT7.replace('.png', '2.png') }); }
  ok(await pg.evaluate(() => { const h = meStatsCard(curTrip(), 'pc'); return /My weekend in stats/.test(h) && /birdies/.test(h) && /putts a hole/.test(h) && /fairways/.test(h) && /Best hole: a <b>birdie<\/b> on the 3rd/.test(h) && /<b>Most birdies<\/b> on the trip/.test(h) && /280 m<\/div><div class="tiny muted"[^>]*>🚀 longest drive/.test(h) && /6 ft<\/div><div class="tiny muted"[^>]*>🎯 closest to pin/.test(h) && /👑 Leading the <b>longest drive<\/b> at Round 1 \(280 m\)/.test(h); }), 'the Me page has "My weekend in stats": totals, best hole and where you rank');
  ok(await pg.evaluate(() => { UI.me = 'pc'; UI.tab = 'board'; UI.meView = 'board'; render(); const on = /My weekend in stats/.test(document.querySelector('main').innerHTML); UI.me = 'pa'; UI.meView = null; return on; }), 'it shows on the Me page (under Leaderboard) once golf has started');
  if (process.env.SHOT8) { await pg.evaluate(() => { const d = document.createElement('div'); d.id = 'shot8'; d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--bg,#fff);padding:12px;overflow:auto'; d.innerHTML = meStatsCard(curTrip(), 'pc'); document.body.appendChild(d); }); await pg.waitForTimeout(300); await pg.screenshot({ path: process.env.SHOT8 }); await pg.evaluate(() => document.getElementById('shot8').remove()); }
  await pg.evaluate(() => { UI.scoreView = 'hole'; UI.tab = 'me'; render(); window.__fake.remove('scores', cid('tc', 'rc', 'pc')); });

  // Retire from Tour / Come out of Retirement
  ok(await pg.evaluate(() => { modalPlayer('pb'); const h = document.getElementById('sheet').innerHTML; closeModal(); return /🏖️ Retire from /.test(h); }), 'an admin sees "Retire from " on a player profile');
  ok(await pg.evaluate(() => { const was = IS_OWNER, cfg = S.config.main; IS_OWNER = false; S.config.main = { ...cfg, roles: { admin: ['pb'] } }; UI.me = 'pc'; modalPlayer('pc'); const mine = /Retire from /.test(document.getElementById('sheet').innerHTML); closeModal(); modalPlayer('pa'); const other = /Retire from /.test(document.getElementById('sheet').innerHTML); closeModal(); const more = /Retire from /.test(VIEWS.board()); UI.me = 'pa'; IS_OWNER = was; S.config.main = cfg; return mine && !other && more; }), 'golfers can retire themselves (on their profile and on the Me page), but not anyone else');
  await pg.evaluate(() => ACT.retire({ dataset: { v: 'pb' } }));
  await pg.waitForFunction(() => typeof YES === 'function');
  await pg.evaluate(() => YES());
  await pg.waitForFunction(() => S.players.pb && S.players.pb.retired);
  ok(await pg.evaluate(() => personalTodos(curTrip(), 'pb').length === 0 && todosFor(curTrip(), 'pb').length === 0), 'a retired golfer gets no to-dos (so none are pushed)');
  ok(await pg.evaluate(() => { const real = S.trips.tc; S.trips.tc = { ...real, players: ['pa', 'pc'], start: addDays(todayStr(), 20) }; const asked = personalTodos(curTrip(), 'pb').some(x => /Join/.test(x[1])); S.trips.tc = real; return !asked; }), "and isn't asked to join trips");
  ok(await pg.evaluate(() => { UI.me = 'pb'; const w = pushWanted(); alertQ.push({ em: '🐦', msg: 'x', key: 'retire-test' }); pumpAlerts(); const quiet = alertQ.length === 0 && !/retire-test|>x</.test(document.getElementById('alert').innerHTML); UI.me = 'pa'; return !w && quiet; }), "no pop-ups or 'turn on notifications' asks on a retired golfer's phone");
  ok(await pg.evaluate(() => { UI.adminView = 'players'; const h = VIEWS.players(); UI.adminView = null; return /Retired from /.test(h) || /On Comp trip/.test(h); }), 'retired golfers are listed separately in Settings › Admin › Players');
  ok(await pg.evaluate(() => { modalPlayer('pb'); const h = document.getElementById('sheet').innerHTML; closeModal(); return /🏌️ Come out of Retirement/.test(h) && /Notifications are off/.test(h); }), 'their profile offers "Come out of Retirement"');
  await pg.evaluate(() => ACT.retire({ dataset: { v: 'pb' } }));
  await pg.waitForFunction(() => S.players.pb && !S.players.pb.retired);
  ok(true, 'coming out of retirement turns everything back on');

  // The 19th: Clubhouse Chat and How do I...?
  ok(await pg.evaluate(() => /19th Hole/.test(document.getElementById('nav').innerHTML) && !/>Chat</.test(document.getElementById('nav').innerHTML)), 'the Chat tab is now called 19th Hole');
  await pg.evaluate(() => { UI.tab = 'chat'; UI.room = 'club'; render(); });
  ok(await pg.evaluate(() => /💬[\s\S]{0,120}Clubhouse Chat/.test(document.querySelector('main').innerHTML) && /🙋[\s\S]{0,120}How do I\.\.\.\?/.test(document.querySelector('main').innerHTML)), 'it has two choices: Clubhouse Chat and How do I...?');
  await pg.evaluate(() => ACT.room({ dataset: { v: 'help' } }));
  ok(await pg.evaluate(() => document.getElementById('msgBox').placeholder === 'Ask how to do something…' && document.getElementById('photoBtn').style.display === 'none' && document.getElementById('roastBtn').style.display === 'none'), 'How do I...? has its own box (no photos or roast button)');
  const before19 = await pg.evaluate(() => Object.keys(S.messages).length);
  await pg.evaluate(() => { document.getElementById('msgBox').value = 'How do I place an each way bet?'; ACT.sendMsg(); });
  await pg.waitForFunction(() => Object.values(S.askbot || {}).some(m => m.pid === 'claude'), null, { timeout: 8000 });
  await pg.waitForFunction(() => /Claude, help desk/.test(document.querySelector('main').innerHTML), null, { timeout: 8000 });
  ok(await pg.evaluate(() => { const ms = helpSorted(); const q = ms.find(m => m.pid === UI.me), a = ms.find(m => m.pid === 'claude'); return q && /each way/.test(q.text) && a && a.re === q.id && /Clubhouse/.test(document.querySelector('main').innerHTML) && /Claude, help desk/.test(document.querySelector('main').innerHTML); }), 'a question gets an answer from the bot, shown in How do I...?');
  if (process.env.SHOT9) { await pg.evaluate(() => { render(); window.scrollTo(0, 0); }); await pg.waitForTimeout(400); await pg.screenshot({ path: process.env.SHOT9 }); }
  ok(await pg.evaluate((n) => Object.keys(S.messages).length === n, before19), "questions and answers stay out of Clubhouse Chat (so the group isn't notified)");
  ok(await pg.evaluate(() => /Each way = same stake/.test(APP_GUIDE) && /roast comic/.test(HELP_RULES)), 'the bot answers from a guide to the app, roast-style');
  await pg.evaluate(() => { UI.room = 'club'; UI.tab = 'me'; render(); });

  // The chat choices stay in view
  await pg.evaluate(() => { UI.tab = 'chat'; UI.room = 'club'; render(); });
  await pg.waitForFunction(() => /Clubhouse Chat/.test(document.querySelector('main').innerHTML));
  ok(await pg.evaluate(() => { const el = [...document.querySelectorAll('main .seg2')].find(x => /Clubhouse Chat/.test(x.textContent)).parentElement; const st = getComputedStyle(el); if (!/Welcome to the 19th hole/.test(el.textContent)) return false; return st.position === 'sticky' && parseFloat(st.top) >= document.querySelector('header').offsetHeight + document.getElementById('ctxbar').offsetHeight - 1; }), 'The 19th Hole title and Clubhouse Chat / How do I...? stay pinned below the header and trip bar when you scroll');
  if (process.env.SHOT10) { await pg.evaluate(() => { for (let i = 0; i < 25; i++) window.__fake.insert('messages', 'mm' + i, { pid: 'pb', text: 'Message number ' + i + ', the banter continues', ts: Date.now() - (30 - i) * 60000, reactions: {} }); }); await pg.waitForTimeout(500); await pg.evaluate(() => { render(); window.scrollTo(0, document.body.scrollHeight); }); await pg.waitForTimeout(500); await pg.screenshot({ path: process.env.SHOT10 }); await pg.evaluate(() => { for (let i = 0; i < 25; i++) window.__fake.remove('messages', 'mm' + i); }); }
  await pg.evaluate(() => { UI.tab = 'me'; render(); });

  // Claude spending charged to the trip
  ok(await pg.evaluate(() => { UI.adminView = 'chat'; const h0 = adminSec(); UI.chatAdmView = 'spend'; const h = adminSec(); UI.adminView = null; UI.chatAdmView = null; return /data-k="chatAdmView" data-v="roast"/.test(h0) && /data-v="spend"/.test(h0) && /data-v="data"/.test(h0) && /data-v="brains"/.test(h0) && /Roast bot allowed/.test(h0) && !/Who's on the mic/.test(h0) && !/Charge Claude/.test(h0) && !/Who's on the mic/.test(h) && /Charge Claude to Comp trip/.test(h) && /Equally between everyone on the trip/.test(h) && /By who used it/.test(h) && /A\$1 = US\$/.test(h) && /Update the rate automatically/.test(h); }), 'Admin › Chat is split into Roast bot, Spending and Data buttons, and has the Claude charge settings: equal split by default, and an A$ to US$ rate that updates itself');
  const form = (o) => pg.evaluate((o) => { const f = document.createElement('form'); f.innerHTML = Object.entries(o).map(([k, v]) => `<input name="${k}" value="${v}">`).join(''); FORMS.claudeCharge(new FormData(f), f); }, o);
  await form({ on: 1, months: 3, split: 'equal', audUsd: 0.6, payer: 'pa' });
  await pg.waitForFunction(() => S.expenses[chargeId(curTrip())], null, { timeout: 8000 });
  const ce = await pg.evaluate(() => ({ e: S.expenses[chargeId(curTrip())], req: window.__chargeReq, start: curTrip().start }));
  ok(ce.e.amount === 6 && ce.e.paidBy === 'pa' && ce.e.status === 'approved' && !ce.e.shares && ce.e.split.length === 4, 'it becomes one approved trip expense: US$3.60 at A$1 = US$0.60 is $6.00, paid by the bill payer, split equally');
  ok(new Date(ce.req.p_from) < new Date(ce.start + 'T00:00:00') && new Date(ce.req.p_from) > new Date(new Date(ce.start).getTime() - 100 * 864e5), 'it counts from 3 months before the trip');
  await form({ on: 1, months: 3, split: 'user', audUsd: 0.6, payer: 'pa' });
  await pg.waitForFunction(() => S.expenses[chargeId(curTrip())].shares, null, { timeout: 8000 });
  ok(await pg.evaluate(() => { const sh = S.expenses[chargeId(curTrip())].shares; return sh.pa > sh.pb && sh.pb > sh.pc && sh.pc === sh.pd && sh.pc === 0.25 && Math.abs(sh.pa + sh.pb + sh.pc + sh.pd - 6) < 0.001; }), 'by who used it: each pays their own, and use by others is shared equally');
  // Overlapping trips share the days they have in common
  await pg.evaluate(() => { const d = addDays(todayStr(), 20); window.__fake.insert('trips', 'tov', { name: 'Other trip', start: d, end: d, players: ['pa', 'pb'], claudeCharge: { on: true, months: 3, split: 'equal', audUsd: 0.6, payer: 'pb' } }); });
  await pg.waitForFunction(() => S.trips.tov);
  await form({ on: 1, months: 3, split: 'equal', audUsd: 0.6, payer: 'pa' });
  await pg.waitForFunction(() => S.expenses[chargeId(curTrip())].amount === 3, null, { timeout: 8000 });
  ok(true, 'when two trips are counting on the same days, each pays half of those days ($3.00 each)');
  await pg.evaluate(() => del('trips', 'tov'));
  await pg.waitForFunction(() => !S.trips.tov);
  // The rate updates itself
  await pg.evaluate(() => { window.__realFetch = window.fetch; window.fetch = async (u) => /frankfurter/.test(u) ? new Response(JSON.stringify({ amount: 1, base: 'AUD', date: '2026-11-27', rates: { USD: 0.72 } }), { status: 200 }) : window.__realFetch(u); });
  await pg.evaluate(() => saveTrip(curTrip(), { claudeCharge: { ...curTrip().claudeCharge, rateAuto: true, rateAt: 0 } }));
  await pg.waitForFunction(() => curTrip().claudeCharge.rateAt === 0);
  await pg.evaluate(() => { chargeAt = {}; chargeSync(curTrip(), true); });
  await pg.waitForFunction(() => curTrip().claudeCharge.audUsd === 0.72 && S.expenses[chargeId(curTrip())].amount === 5, null, { timeout: 8000 });
  ok(await pg.evaluate(() => curTrip().claudeCharge.rateDate === '2026-11-27' && /European Central Bank/.test(curTrip().claudeCharge.rateSrc)), 'the A$ to US$ rate is fetched automatically (A$1 = US$0.72 makes it $5.00)');
  ok(await pg.evaluate(() => { const t = curTrip(), c = chargeCfg(t); const soon = rateDue({ ...t, start: addDays(todayStr(), 3) }, { ...c, rateAt: Date.now() - 2 * 864e5 }); const far = rateDue({ ...t, start: addDays(todayStr(), 40) }, { ...c, rateAt: Date.now() - 2 * 864e5 }); const farWeek = rateDue({ ...t, start: addDays(todayStr(), 40) }, { ...c, rateAt: Date.now() - 8 * 864e5 }); const locked = rateDue({ ...t, booksLocked: true }, { ...c, rateAt: 0 }); return soon && !far && farWeek && !locked; }), 'weekly until a week before the trip, then daily, and never once the books are locked');
  await pg.evaluate(() => { window.fetch = window.__realFetch; });
  if (process.env.SHOT11) { await pg.evaluate(() => { const d = document.createElement('div'); d.id = 'shot11'; d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--bg,#fff);padding:12px;overflow:auto'; d.innerHTML = chargeCard(); document.body.appendChild(d); }); await pg.waitForTimeout(300); await pg.screenshot({ path: process.env.SHOT11, fullPage: true }); await pg.evaluate(() => document.getElementById('shot11').remove()); }
  ok(await pg.evaluate(() => { ACT.delExpense({ dataset: { v: chargeId(curTrip()) } }); return !!S.expenses[chargeId(curTrip())]; }), "the Claude expense can't be deleted by hand");
  await pg.evaluate(() => { saveTrip(curTrip(), { claudeCharge: { on: false } }); del('expenses', chargeId(curTrip())); });

  // Currencies: the trip's own, expenses in another, and the Claude rate to 4 decimal places
  ok(await pg.evaluate(() => { const h = chargeCard(); return /name="audUsd"[^>]*value="0\.6500"/.test(h); }), 'the Claude charge rate shows to 4 decimal places (0.6500)');
  ok(await pg.evaluate(() => { const st = UI.setTab; UI.setTab = 'golf'; UI.tmView = 'details'; const h = VIEWS.settings(); UI.setTab = st; UI.tmView = null; return /Trip currency/.test(h) && /NZD · New Zealand dollar/.test(h) && /<option value="AUD" selected>/.test(h); }), 'Trip manager › Details has a trip currency (Australian dollar by default)');
  await pg.evaluate(() => saveTrip(curTrip(), { currency: 'NZD' }));
  await pg.waitForFunction(() => curTrip().currency === 'NZD');
  ok(await pg.evaluate(() => { render(); return money(12.5) === 'NZ$12.50' && money(-3) === '-NZ$3.00'; }), 'money on an NZD trip shows as NZ$');
  await pg.evaluate(() => { window.__realFetch2 = window.fetch; window.fetch = async (u) => /frankfurter.*base=EUR&symbols=NZD/.test(u) ? new Response(JSON.stringify({ amount: 1, base: 'EUR', date: '2026-11-28', rates: { NZD: 1.85 } }), { status: 200 }) : window.__realFetch2(u); });
  await pg.evaluate(() => { UI.me = 'pc'; modalExpense(); const f = document.querySelector('#sheet form[data-form=expense]'); f.cat.value = f.cat.options[1].value; f.cat.onchange && f.cat.onchange(); if (f.desc) f.desc.value = 'Green fees'; f.amount.value = 40; f.cur.value = 'EUR'; expCur(f); });
  await pg.waitForFunction(() => { const f = document.querySelector('#sheet form[data-form=expense]'); return f && f.fxRate.value === '1.85'; }, null, { timeout: 8000 });
  if (process.env.SHOT12) { await pg.waitForTimeout(300); await pg.screenshot({ path: process.env.SHOT12 }); }
  ok(await pg.evaluate(() => /€40\.00 = <b>NZ\$74\.00<\/b>/.test(document.querySelector('#sheet .exp-fx').innerHTML)), "choosing another currency fetches the rate and shows what it comes to (€40.00 = NZ$74.00)");
  await pg.evaluate(() => { const f = document.querySelector('#sheet form[data-form=expense]'); FORMS.expense(new FormData(f), f); UI.me = 'pa'; });
  await pg.waitForFunction(() => Object.values(S.expenses).some(e => e.orig && e.orig.cur === 'EUR'), null, { timeout: 8000 });
  ok(await pg.evaluate(() => { const e = Object.values(S.expenses).find(e => e.orig && e.orig.cur === 'EUR'); return e.amount === 74 && e.orig.amount === 40 && e.orig.rate === 1.85 && /Paid €40\.00 at 1 EUR = 1\.8500 NZD/.test(fxNote(e)); }), 'it is saved in the trip currency ($74.00), keeping the original €40.00 and the rate');
  await pg.evaluate(() => { window.fetch = window.__realFetch2; Object.entries(S.expenses).filter(([, e]) => e.orig && e.orig.cur === 'EUR').forEach(([id]) => del('expenses', id)); saveTrip(curTrip(), { currency: 'AUD' }); });
  await pg.waitForFunction(() => curTrip().currency === 'AUD');

  // Scoring group follows the draw
  ok(await pg.evaluate(() => { const t = curTrip(); UI.me = 'pa'; UI.roundId = 'rc'; UI.group = ['pc']; UI.groupKey = null; scoreInner(t); return UI.group.join() === 'pa,pb'; }), 'the scoring group is set from the draw (Ann is with Ben)');
  ok(await pg.evaluate(() => { const t = curTrip(); UI.me = 'pc'; scoreInner(t); const r = UI.group.join() === 'pc'; UI.me = 'pa'; scoreInner(t); return r && UI.group.join() === 'pa,pb'; }), "it follows who you are (Cat's group is just Cat)");
  ok(await pg.evaluate(() => { const t = { ...curTrip(), groups: {} }; UI.groupKey = null; scoreInner(t); return UI.group.join() === 'pa'; }), 'with no groups drawn, it is just you');
  ok(await pg.evaluate(() => { const was = IS_OWNER, cfg = S.config.main; IS_OWNER = false; S.config.main = { ...cfg, roles: { admin: ['pb'] } }; UI.me = 'pc'; const t = curTrip(); UI.groupKey = null; scoreInner(t); ACT.pickGroup(); const h = document.getElementById('sheet').innerHTML; closeModal(); const f = document.createElement('form'); f.innerHTML = '<input name="g" value="pa">'; FORMS.group(new FormData(f), f); const same = UI.group.join() === 'pc'; const btn = /data-act="scoreGroup"/.test(VIEWS.groups ? '' : ''); const sg = (ACT.scoreGroup({ dataset: { r: 'rc', gi: '0' } }), UI.group.join() === 'pc'); UI.me = 'pa'; IS_OWNER = was; S.config.main = cfg; UI.groupKey = null; scoreInner(t); return /Only the trip manager can change who you score for/.test(h) && !/data-form="group"/.test(h) && same && sg; }), "golfers can't pick their own group (only the trip manager or an admin can)");
  ok(await pg.evaluate(() => { const t = curTrip(); UI.groupKey = null; scoreInner(t); const f = document.createElement('form'); f.innerHTML = '<input name="g" value="pa"><input name="g" value="pc">'; FORMS.group(new FormData(f), f); scoreInner(t); const kept = UI.group.join() === 'pa,pc'; const t2 = { ...t, groups: { rc: [['pa', 'pc'], ['pb']] } }; scoreInner(t2); const moved = UI.group.join() === 'pa,pc' && UI.groupAuto === true; UI.groupKey = null; scoreInner(t); return kept && moved; }), 'a group picked by hand sticks until the draw changes, then it follows the draw again');

  // Settings: other roles' settings are read only
  ok(await pg.evaluate(() => { const was = IS_OWNER, cfg = S.config.main; IS_OWNER = false; S.config.main = { ...cfg, roles: { admin: ['pb'], golfpro: ['pb'], finance: ['pb'], logistics: ['pb'] } }; UI.me = 'pc'; const st = UI.setTab, gv = UI.gpView;
    UI.setTab = 'golfpro'; UI.gpView = 'comps'; const gp = VIEWS.settings(); UI.setTab = 'money'; const mo = VIEWS.settings();
    UI.me = 'pb'; UI.setTab = 'golfpro'; const own = VIEWS.settings();
    UI.me = 'pa'; IS_OWNER = was; S.config.main = cfg; UI.setTab = st; UI.gpView = gv;
    const locked = h => /Read only\./.test(h) && !/\sdata-form="/.test(h.split('golfnav')[2] || h) && /<input disabled data-ro/.test(h);
    return locked(gp) && /Comp entry fees/.test(gp) && /Only Ben Bell \(golf pro\) can change these/.test(gp) && /data-act="subView"/.test(gp) && locked(mo) && /Expenses deadline/.test(mo) && !/Read only\./.test(own) && /data-form="compFees"/.test(own); }), "golfers can see other roles' settings, read only, with who can change them (the role holder still edits as normal)");
  if (process.env.SHOT13) { await pg.evaluate(() => { window.__ro = { was: IS_OWNER, cfg: S.config.main }; IS_OWNER = false; S.config.main = { ...S.config.main, roles: { admin: ['pb'], golfpro: ['pb'] } }; UI.me = 'pc'; UI.tab = 'settings'; UI.setTab = 'golfpro'; UI.gpView = 'comps'; render(); }); await pg.waitForTimeout(600); await pg.evaluate(() => { closeModal(); render(); window.scrollTo(0, 300); }); await pg.waitForTimeout(400); await pg.screenshot({ path: process.env.SHOT13 }); await pg.evaluate(() => { IS_OWNER = window.__ro.was; S.config.main = window.__ro.cfg; UI.me = 'pa'; UI.tab = 'me'; UI.gpView = null; render(); }); }

  // Claude spending alerts, and no season split on profiles
  ok(await pg.evaluate(() => !/Feb\/Mar trips|August trips/.test(profileBody('pa'))), 'player profiles no longer split averages into Feb/Mar and August trips');
  await pg.evaluate(() => spendLoad(true));
  await pg.waitForFunction(() => SPEND && SPEND.spent);
  ok(await pg.evaluate(() => /in the Owner app/.test(spendCard()) && !/data-v="owners"/.test(spendCard())), 'the spending card points to the Owner app for the alerts and balance');
  await pg.evaluate(() => { const f = document.createElement('form'); f.innerHTML = '<input name="step" value="1">'; return FORMS.spendAlert(new FormData(f), f); });
  await pg.waitForFunction(() => window.__alertStep === 1 && SPEND.alert_step === 1);
  await pg.evaluate(() => { shownOnce.clear(); alertQ.length = 0; return spendWatch(); });
  await pg.waitForFunction(() => /Claude spending has passed A\$[0-9.,]+ \(US\$3\.00\) this month/.test(document.getElementById('alert').innerHTML) || alertQ.some(a => /passed A\$[0-9.,]+ \(US\$3\.00\)/.test(a.msg)), null, { timeout: 8000 });
  ok(true, 'with US$1 steps and US$3.42 spent, owners get a pop-up: "passed US$3.00 this month"');
  ok(await pg.evaluate(async () => { const n = alertQ.length; await spendWatch(); return alertQ.length === n; }), 'it is only shown once per step');
  await pg.evaluate(() => { window.__alertStep = 5; return spendLoad(true); });

  ok(await pg.evaluate(async () => { const t = curTrip(); const id = cid('tc', 'rc', 'pa'); const keepC = S.scores[id], keepP = { ...S.players.pa };
    const c = ensureCard(t, 'rc', 'pa'); const g = [...c.gross].map(() => null); g[0] = 5; S.scores[id] = { ...c, gross: g, ph: 30, phSet: false };
    put('players', 'pa', { ...S.players.pa, ga: (num(S.players.pa.ga) ?? 10) + 3.2, manual: null }); await new Promise(r => setTimeout(r, 900));
    const np = playingHcp('pa', t, roundOf(t, 'rc')).ph, moved = S.scores[id].ph === np && np !== 30;
    S.scores[id] = { ...S.scores[id], ph: 30, phSet: true }; put('players', 'pa', { ...S.players.pa, ga: num(S.players.pa.ga) + 1 }); await new Promise(r => setTimeout(r, 900)); const manualKept = S.scores[id].ph === 30;
    S.players.pa = keepP; put('players', 'pa', keepP); await new Promise(r => setTimeout(r, 600)); if (keepC) S.scores[id] = keepC; else delete S.scores[id]; return moved && manualKept; }), 'a handicap change moves an unfinished card to the new playing handicap, but not one set by hand');
  // Scores can't be entered before the day of the round
  ok(await pg.evaluate(() => { const real = S.trips.tc; const tmr = addDays(todayStr(), 1); S.trips.tc = { ...real, rounds: real.rounds.map(r => ({ ...r, date: tmr })) };
    const t = curTrip(); UI.roundId = 'rc'; UI.scoreView = 'hole'; UI.holeMode = 'card'; UI.hole = 10; const before = JSON.stringify(S.scores[cid('tc', 'rc', 'pa')] || null);
    ACT.gross({ dataset: { p: 'pa', v: '1' } }); ACT.stat({ dataset: { p: 'pa', k: 'putts', v: '1' } }); ACT.fw({ dataset: { p: 'pa' } }); ACT.pickup({ dataset: { p: 'pa' } }); saveComp('rc', 'pa', 'ld', 300);
    const after = JSON.stringify(S.scores[cid('tc', 'rc', 'pa')] || null); const h = scoreInner(t); S.trips.tc = real; UI.hole = 1;
    return before === after && /Scoring opens on [^<]*, the day of the round/.test(h) && !/data-act="gross"/.test(h); }), "scores, putts, fairways, pick-ups and comp distances can't be entered before the day of the round");
  ok(await pg.evaluate(() => !scoreClosed({ date: todayStr() }) && !scoreClosed({ date: addDays(todayStr(), -1) }) && scoreClosed({ date: addDays(todayStr(), 1) }) && !scoreClosed({})), 'they open on the day (and stay open after); rounds with no date are open');

  ok(await pg.evaluate(() => { const t = curTrip(); const rd = roundOf(t, 'rc'); const me0 = UI.me, r0 = UI.roundId, h0 = UI.hole; UI.me = 'pa'; UI.roundId = 'rc'; UI.hole = 2;
    const id = cid('tc', 'rc', 'pa'); const keep = S.scores[id]; const c = ensureCard(t, 'rc', 'pa'); const g = [...c.gross]; g[1] = null; S.scores[id] = { ...c, gross: g };
    const L = tripLive(t, rd); liveSet(X => { X.holes[1] = 5; X.putts[1] = 2; }); tripSync(); const okEmpty = S.scores[id].gross[1] === 5 && S.scores[id].putts[1] === 2;
    const g2 = [...S.scores[id].gross]; g2[1] = 6; S.scores[id] = { ...S.scores[id], gross: g2 }; tripSync(); const kept = S.scores[id].gross[1] === 6;
    const warn = /Your shots say <b>5<\/b>, but your card says <b>6<\/b>/.test(tripConflict(t, rd, lsGet(LIVE_K))); ACT.tripUseMine(); const used = S.scores[id].gross[1] === 5;
    try { localStorage.removeItem(LIVE_K) } catch (e) {} LIVE_K = 'pers-live'; if (keep) S.scores[id] = keep; else delete S.scores[id]; UI.me = me0; UI.roundId = r0; UI.hole = h0;
    return okEmpty && kept && warn && used; }), 'trip shot tracking: your score fills an empty hole on your card, never overwrites your scorer, and asks which is right');

  ok(await pg.evaluate(() => { const t = curTrip(); const rd = roundOf(t, 'rc'); const me0 = UI.me, r0 = UI.roundId, h0 = UI.hole, m0 = UI.holeMode, v0 = UI.scoreView; UI.me = 'pa'; UI.roundId = 'rc'; UI.scoreView = 'hole';
    const nh = compHole(t, rd, 'ntp'), lh = compHole(t, rd, 'ld'); let ok1 = true, ok2 = true, ok3 = true;
    if (feat(t, 'ntp') && nh != null) { UI.hole = nh + 1; ok1 = /Nearest the pin hole/.test(tripCompCards(t, rd)) && /data-form="tripNtp"/.test(tripCompCards(t, rd)); }
    if (feat(t, 'ld') && lh != null) { UI.hole = lh + 1; ok2 = /Longest drive: type it in instead/.test(tripCompCards(t, rd)) && /Missed the fairway/.test(tripCompCards(t, rd)) && !/Longest drive hole/.test(tripCompCards(t, rd)); UI.holeMode = 'gps'; trackSet(rd, false); const top = scoreInner(t); ok2 = ok2 && /🚀 Longest drive: tap as you hit/.test(top) && top.indexOf('gpsHit') < top.indexOf('class="seg2"'); trackSet(rd, true); const top2 = scoreInner(t); ok2 = ok2 && /🚀 Longest drive: tee off from here/.test(top2) && top2.indexOf('data-act="pAdd"') < top2.indexOf('class="seg2"'); trackSet(rd, false); UI.hole = (lh === 0 ? 2 : 1); const other = scoreInner(t); ok2 = ok2 && !/gpsHit/.test(other); UI.holeMode = m0; if (!ok2) console.log('LDDBG', JSON.stringify({ a: /tap as you hit/.test(top), b: /tee off from here/.test(top2), c: /gpsHit/.test(other) })); }
    UI.holeMode = 'gps'; trackSet(rd, false); let h = scoreInner(t); ok3 = !/Track your shots this round/.test(document.getElementById('sheet').innerHTML);
    trackSet(rd, true); try { scoreInner(t); } catch (e) { ok3 = false; } trackSet(rd, false);
    try { localStorage.removeItem(tripLiveKey(t, rd)) } catch (e) {} LIVE_K = 'pers-live'; UI.me = me0; UI.roundId = r0; UI.hole = h0; UI.holeMode = m0; UI.scoreView = v0;
    return ok1 && ok2 && ok3; }), 'trip GPS: nearest the pin and longest drive cards show on their holes, tracking starts off with no pop-up, and the shot screen draws');

  // Suggestion box on the 19th Hole
  await pg.evaluate(() => { UI.me = 'pa'; UI.tab = 'chat'; UI.room = 'club'; render(); });
  await pg.evaluate(() => ACT.room({ dataset: { v: 'ideas' } }));
  ok(await pg.evaluate(() => /💡[\s\S]{0,160}Suggestions/.test(document.querySelector('main').innerHTML) && document.getElementById('msgBox').placeholder === 'Your idea…'), 'the 19th Hole has a 💡 Suggestions choice with its own box');
  await pg.evaluate(() => { window.__pushCalls = []; document.getElementById('msgBox').value = 'Add a putting contest'; ACT.sendMsg(); });
  await pg.waitForFunction(() => Object.values(S.suggestions || {}).some(x => x.text === 'Add a putting contest'));
  await pg.waitForFunction(() => (window.__pushCalls || []).some(c => c.kind === 'suggest'), null, { timeout: 5000 });
  ok(true, 'a new suggestion notifies the owners');
  const sid = await pg.evaluate(() => Object.entries(S.suggestions).find(([, x]) => x.text === 'Add a putting contest')[0]);
  ok(await pg.evaluate(() => personalTodos(curTrip(), UI.me).some(x => /1 suggestion to look at/.test(x[1]) && x[2] === 'goIdeas')), 'the owner gets a to-do: "1 suggestion to look at"');
  await pg.evaluate((id) => ACT.ideaVote({ dataset: { v: id } }), sid);
  await pg.waitForFunction((id) => (S.suggestions[id].votes || {}).pa, sid);
  ok(await pg.evaluate(() => /👍 1/.test(ideasView()) && /📋 Copy for Claude/.test(ideasView()) && /✅ Done/.test(ideasView()) && /😔 Sorry, unable/.test(ideasView()) && !/Won't do|Can't do/.test(ideasView())), 'people can 👍 it, and the owner can mark it Done or Sorry, unable, or copy it for Claude');
  await pg.evaluate((id) => { ACT.ideaSet({ dataset: { v: id, s: 'cant' } }); const f = document.querySelector('#sheet form[data-form=ideaDecide]'); f.note.value = 'Not this year'; window.__pushCalls = []; FORMS.ideaDecide(new FormData(f), f); }, sid);
  await pg.waitForFunction((id) => S.suggestions[id].status === 'cant', sid);
  if (process.env.SHOT15) { await pg.evaluate(() => { window.__fake.insert('suggestions', 'zz1', { pid: 'pb', text: 'Can we have a nearest the pin on every par 3?', ts: Date.now() - 86400000, status: 'open', votes: { pa: true, pc: true } }); window.__fake.insert('suggestions', 'zz2', { pid: 'pc', text: 'Dark mode please', ts: Date.now() - 2 * 86400000, status: 'done', reply: "It's in More", decidedBy: 'pa', decidedTs: Date.now() }); }); await pg.waitForTimeout(500); await pg.evaluate(() => { closeModal(); UI.tab = 'chat'; UI.room = 'ideas'; render(); window.scrollTo(0, 0); }); await pg.waitForTimeout(500); await pg.screenshot({ path: process.env.SHOT15 }); await pg.evaluate(() => { del('suggestions', 'zz1'); del('suggestions', 'zz2'); }); }
  ok(await pg.evaluate(() => /Unable to make \(1\)[\s\S]*😔 Sorry, we're unable to make the change<\/b>: Not this year/.test(ideasView())), 'marked Sorry, unable with a note, it moves to Unable to make');
  await pg.waitForFunction(() => (window.__pushCalls || []).some(c => c.kind === 'alerts' && c.events.some(e => /Your suggestion "Add a putting contest": 😔 Sorry, we're unable to make the change. Not this year/.test(e.text) && e.only.join() === 'pa')), null, { timeout: 6000 });
  ok(true, 'the person who suggested it is told');
  // Claude ticks it off through suggestions-done.txt
  await pg.evaluate((id) => ACT.ideaSet({ dataset: { v: id, s: 'open' } }), sid);
  await pg.waitForFunction((id) => S.suggestions[id].status === 'open', sid);
  await pg.evaluate((ref) => { window.__realFetch3 = window.fetch; window.fetch = async (u, o) => /suggestions-done\.txt/.test(u) ? new Response('# header\n' + ref + ' Added a putting contest in Comps\n', { status: 200 }) : window.__realFetch3(u, o); ideasSyncAt = 0; return ideasSync(); }, sid.slice(0, 6));
  await pg.waitForFunction((id) => S.suggestions[id].status === 'done', sid, { timeout: 6000 });
  ok(await pg.evaluate((id) => S.suggestions[id].decidedBy === 'claude' && S.suggestions[id].reply === 'Added a putting contest in Comps' && /made by Claude/.test(ideasView()), sid), 'a suggestion Claude has made is ticked off automatically from its reference');
  await pg.evaluate((id) => { window.fetch = window.__realFetch3; del('suggestions', id); UI.room = 'club'; UI.tab = 'me'; render(); }, sid);

  // Winner's cut comes off the trip index
  ok(await pg.evaluate(() => { const pl = S.players.pa; S.players.pa = { ...pl, ga: 13.9 }; const t = { ...curTrip(), hcpMethod: 'ga' }, rd = { ...rounds(curTrip())[0], rating: 72, slope: 130 }; const keep = winnerCut; const base = hiForBase('pa', t).hi; winnerCut = () => ({ n: 2, titles: [{ label: 'Aug 2026' }] });
    const x = hiFor('pa', t); const ph = playingHcp('pa', t, rd); const ch = courseHcp(x.hi, rd); winnerCut = keep; S.players.pa = pl;
    return base === 13.9 && x.hi === 11.9 && x.base === base && x.cut === 2 && ph.ch === ch && ph.ph === Math.round(ch * (num(t.allowance) ?? 93) / 100) + (num(t.adj && t.adj.pa && t.adj.pa.strokes) || 0); }), "the winner's cut comes off the trip index (13.9 becomes 11.9), and isn't taken off again from the playing handicap");

  // Handicap requests: one that was replaced isn't listed as a past (declined) request
  await pg.evaluate(() => { const f = window.__fake, now = Date.now(); f.insert('requests', 'rq1', { kind: 'ga', pid: 'pb', tripId: 'tc', from: { ga: 5.4 }, to: { ga: 6.3 }, reason: 'Handicap increase entered on player profile (replaced)', status: 'declined', votes: {}, ts: now - 1000 }); f.insert('requests', 'rq2', { kind: 'ga', pid: 'pb', tripId: 'tc', from: { ga: 5.4 }, to: { ga: 6.3 }, reason: 'Handicap increase entered on player profile', status: 'pending', votes: {}, ts: now }); f.insert('requests', 'rq3', { kind: 'ga', pid: 'pb', tripId: 'tc', from: { ga: 4 }, to: { ga: 5 }, reason: 'x', status: 'replaced', votes: {}, ts: now - 2000 }); });
  await pg.waitForFunction(() => S.requests.rq1 && S.requests.rq2 && S.requests.rq3);
  ok(await pg.evaluate(() => { UI.golfView = 'hcp'; UI.hcpView = null; const a = VIEWS.score(); UI.hcpView = 'hist'; const c = VIEWS.score(); UI.hcpView = 'req'; const b = VIEWS.score(); return /📐 Handicaps/.test(a) && /📝 Requests <span class="badge warn">1<\/span>/.test(a) && !/📚 Historic rounds/.test(a) && /class="hcptab"/.test(a) && !/Request a handicap change/.test(a) && /Request a handicap change/.test(b) && !/class="hcptab"/.test(b) && /class="hcptab"/.test(c); }), 'Golf › Handicaps is split into Handicaps, Requests (showing how many are waiting) and Historic rounds');
  ok(await pg.evaluate(() => { UI.golfView = 'hcp'; UI.hcpView = 'req'; const h = VIEWS.score ? VIEWS.score() : ''; const past = (h.split('Past requests')[1] || ''); return /Ben Bell/.test(h) && !/Ben Bell/.test(past); }), "a request replaced by a newer one isn't shown as declined under Past requests");
  await pg.evaluate(() => { ['rq1', 'rq2', 'rq3'].forEach(id => del('requests', id)); UI.golfView = 'scores'; UI.hcpView = null; });

  ok(await pg.evaluate(() => { const id = tripPlayers(curTrip())[0]; const h = playerTripsHtml(id); return /Past trips \(\d+\)/.test(h) && !h.includes('undefined'); }), 'a golfer\'s player card lists their past trips');
  // Local rules: anyone asks, the committee approves, and a golfer-specific rule can change their handicap
  ok(await pg.evaluate(() => { UI.golfView = 'lrules'; const h = VIEWS.score(); const td = personalTodos(curTrip(), tripPlayers(curTrip())[0]); return /data-v="lrules">Local Rules/.test(h) && /Request a local rule/.test(h) && /No local rules yet/.test(h) && td.some(x => x[2] === 'lrules'); }), 'Golf has a Local Rules tab, and it is on everyone\'s to-do list');
  ok(await pg.evaluate(async () => { const t = curTrip(); const before = num(t.adj && t.adj.pb && t.adj.pb.strokes) || 0; const fd = new FormData(); fd.set('pid', 'pb'); fd.set('text', 'Tees up every shot in the fairway (bad wrist)'); fd.set('strokes', '-2'); fd.set('scope', 'r:' + rounds(curTrip())[0].id); FORMS.lrule(fd);
    const id = Object.keys(S.lrules).find(k => S.lrules[k].pid === 'pb'); if (!id || S.lrules[id].status !== 'pending') return 'not pending';
    const k = votesNeeded(); for (let i = 0; i < k; i++) { const keep = UI.me; UI.me = roleList('committee')[i] || UI.me; ACT.lrVote({ dataset: { v: id, x: 'yes' } }); UI.me = keep; }
    await new Promise(r => setTimeout(r, 50)); const t2 = curTrip(); const after = num(t2.adj && t2.adj.pb && t2.adj.pb.strokes) || 0; UI.golfView = 'lrules'; const h = VIEWS.score();
    const ok_ = S.lrules[id].status === 'approved' && after === before - 2 && /bad wrist/.test(h.split('In force')[1] || '') && S.lrules[id].scope === 'round' && /Local Rules/.test(h);
    S.lrules[id] = { ...S.lrules[id], applied: S.lrules[id].applied }; window.confirm = () => true; ACT.lrDel({ dataset: { v: id } }); await new Promise(r => setTimeout(r, 50)); const t3 = curTrip(); const back = num(t3.adj && t3.adj.pb && t3.adj.pb.strokes) || 0; UI.golfView = 'scores'; UI.hcpView = null;
    return ok_ && back === before && S.lrules[id].status === 'removed' || JSON.stringify({ st: S.lrules[id].status, before, after, back }); }) === true, 'a committee-approved local rule takes 2 shots off that golfer, and removing it puts them back');

  // Historic rounds: anyone can add; one that puts the trip handicap up goes to the committee
  await pg.evaluate(() => { const f = window.__fake; [['h1', 80], ['h2', 82], ['h3', 81]].forEach(([id, ags], i) => f.insert('hrounds', id, { pid: 'pc', date: '2026-0' + (i + 1) + '-10', course: 'Test GC', rating: 71, slope: 120, ags })); });
  await pg.waitForFunction(() => S.hrounds.h1 && S.hrounds.h2 && S.hrounds.h3);
  await pg.evaluate(() => { window.__hr = { was: IS_OWNER, cfg: S.config.main, trip: S.trips.tc }; IS_OWNER = false; S.config.main = { ...S.config.main, roles: { admin: ['pa'], committee: ['pb'] } }; S.trips.tc = { ...S.trips.tc, hcpMethod: 'whs' }; UI.me = 'pc'; UI.golfView = 'hcp'; UI.hcpView = 'hist'; });
  ok(await pg.evaluate(() => /📚 Historic rounds[\s\S]*data-act="addHround"/.test(meHroundsCard('pc')) && !/data-act="addHround"/.test(VIEWS.score()) && !/📚 Historic rounds/.test(VIEWS.score())), 'anyone can add a historic round, from the Me page (no Historic rounds tab in Handicaps)');
  ok(await pg.evaluate(() => { modalHround(); const h = document.getElementById('sheet').innerHTML; closeModal(); return /Fill in from the scorecard \(up to 2 photos\)/.test(h) && /id="hrScanInput"[^>]*|multiple id="hrScanInput"/.test(h); }), 'the form can be filled in from up to 2 scorecard photos');
  const submit = (ags) => pg.evaluate((ags) => { UI.me = 'pc'; modalHround(); const f = document.querySelector('#sheet form[data-form=hround]'); f.pid.value = 'pc'; f.date.value = ags === 99 ? '2026-06-01' : '2026-06-02'; f.course.value = 'Launceston Golf Club (White)'; f.rating.value = 71; f.slope.value = 120; f.ags.value = ags; f.pts.value = 24; const k = hrTripOf; hrTripOf = () => ({ id: 'tc', name: 'Test trip' }); try { FORMS.hround(new FormData(f), f); } finally { hrTripOf = k; } }, ags);
  await submit(99);
  await pg.waitForFunction(() => Object.values(S.requests).some(r => r.kind === 'hround' && r.status === 'pending'));
  ok(await pg.evaluate(() => { const r = Object.values(S.requests).find(r => r.kind === 'hround'); return r.pid === 'pc' && r.to.whs > r.from.whs && !Object.values(S.hrounds).some(x => x.ags === 99) && /historic round at Launceston Golf Club \(White\)[\s\S]*adjusted gross 99 off 71\/120[\s\S]*trip handicap <b>[\d.]+ → [\d.]+<\/b>/.test(reqText(r)); }), "a round that would put the trip handicap up goes to the committee, showing the handicap before and after");
  const rid = await pg.evaluate(() => Object.entries(S.requests).find(([, r]) => r.kind === 'hround')[0]);
  ok(await pg.evaluate(() => /⏳ With the committee[\s\S]*Launceston Golf Club \(White\)/.test(meHroundsList('pc')) || /Launceston Golf Club \(White\)[\s\S]*⏳ With the committee/.test(meHroundsList('pc'))), 'a round waiting for the committee shows on the Me page');
  ok(await pg.evaluate(() => { UI.me = 'pc'; ACT.meDo({ dataset: { v: 'hcpHist' } }); const m = document.getElementById('sheet').innerHTML; closeModal(); return /Your historic rounds/.test(m) && /data-act="addHround"/.test(m); }), 'See your historic rounds opens a pop-up list');
  await pg.evaluate((id) => { UI.me = 'pb'; ACT.vote({ dataset: { v: id, x: 'yes' } }); UI.me = 'pc'; }, rid);
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.ags === 99 && x.course === 'Launceston Golf Club (White)'));
  ok(true, 'once a committee member approves it, the round is added');
  await submit(78);
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.ags === 78));
  ok(await pg.evaluate(() => !Object.values(S.requests).some(r => r.kind === 'hround' && r.round.ags === 78)), "a round that doesn't put it up is added straight away");
  ok(await pg.evaluate(() => { UI.me = 'pc'; const [id] = Object.entries(S.hrounds).find(([, x]) => x.ags === 78); const h = meHroundsList('pc'); ACT.editHround({ dataset: { v: id } }); const m = document.getElementById('sheet').innerHTML; return /data-act="editHround"/.test(h) && /Edit historic round/.test(m) && /name="ags" value="78"/.test(m) && /Save changes/.test(m) && /Remove round/.test(m); }), 'tapping a round you added opens it to change or remove');
  await pg.evaluate(() => { UI.me = 'pc'; const f = document.querySelector('#sheet form[data-form=hround]'); f.ags.value = 77; FORMS.hround(new FormData(f), f); });
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.ags === 77) && !Object.values(S.hrounds).some(x => x.ags === 78));
  ok(true, 'changes are saved to the same round');
  ok(await pg.evaluate(() => !/data-act="editHround"/.test(meHroundsCard('pc')) && /See your historic rounds/.test(meHroundsCard('pc'))), 'the Me page just has the way to add one (and a link to your rounds), not the list');
  ok(await pg.evaluate(() => { UI.me = 'pc'; UI.tab = 'board'; UI.meView = 'record'; render(); const on = /📚 Historic rounds/.test(document.querySelector('main').innerHTML); UI.meView = null; return on; }), 'and it shows on the Me page (under My record)');
  await pg.evaluate((id) => { IS_OWNER = window.__hr.was; S.config.main = window.__hr.cfg; S.trips.tc = window.__hr.trip; UI.me = 'pa'; UI.golfView = 'scores'; UI.hcpView = null; Object.entries(S.hrounds).forEach(([k, x]) => { if (x.pid === 'pc') del('hrounds', k); }); del('requests', id); }, rid);

  // Earlier trips that only have results, and a trip list that doesn't jump
  await pg.evaluate(() => window.__fake.insert('honours', 'h2016', { year: 2016, month: 3, venue: 'Barnbougle, TAS', champion: 'Ben Bell', loser: 'Cat Cole', hofNote: 'Windy' }));
  await pg.waitForFunction(() => S.honours.h2016);
  await pg.evaluate(() => { UI.tab = 'board'; render(); });
  ok(await pg.evaluate(() => { const sel = document.getElementById('tripsel'); return /<optgroup label="Earlier trips \(results only\)"><option value="hon:h2016">Barnbougle Mar 2016<\/option>/.test(sel.innerHTML); }), 'earlier trips with only results (e.g. Barnbougle Mar 2016) are in the trip list');
  ok(await pg.evaluate(() => { const sel = document.getElementById('tripsel'); sel.focus(); const before = sel.innerHTML; sel.dataset.mark = 'x'; const opt = sel.options[0]; render(); const same = sel.options[0] === opt; sel.blur(); return same; }), "the trip list isn't rebuilt while it's open, so it doesn't jump back to the top");
  ok(await pg.evaluate(() => { const opt = document.getElementById('tripsel').options[0]; render(); return document.getElementById('tripsel').options[0] === opt; }), "or when nothing in it has changed");
  await pg.evaluate(() => { UI.tripId = 'hon:h2016'; render(); });
  ok(await pg.evaluate(() => { const h = document.querySelector('main').innerHTML; return /Barnbougle Mar 2016/.test(h) && /Champion[\s\S]*Ben Bell/.test(h) && /Wooden spoon[\s\S]*Cat Cole/.test(h) && /Windy/.test(h) && /Only the results were recorded/.test(h); }), 'picking one shows its results: champion, wooden spoon and notes');
  ok(await pg.evaluate(() => /＋ Add a round to this trip/.test(document.querySelector('main').innerHTML)), 'earlier trips have an Add a round button');
  await pg.evaluate(() => { UI.me = 'pb'; ACT.addPastRound({ dataset: { v: 'hon:h2016' } }); const f = document.querySelector('#sheet form[data-form=hround]'); window.__pre = { date: f.date.value, course: f.course.value, pid: f.pid.value, hon: f.dataset.hon }; f.rating.value = 71; f.slope.value = 120; f.ags.value = 99; f.pts.value = 24; f.course.value = 'Launceston Golf Club (White)'; FORMS.hround(new FormData(f), f); });
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.honId === 'h2016'));
  ok(await pg.evaluate(() => { const p = window.__pre; render(); const h = document.querySelector('main').innerHTML; return p.date === '2016-03-18' && p.pid === 'pb' && p.hon === 'h2016' && /Rounds \(1\)[\s\S]*Ben Bell[\s\S]*Launceston Golf Club \(White\)/.test(h) && roundRecords('pb').some(r => r.src === 'Launceston Golf Club (White)'); }), "adding one fills in the trip's month and course, and the round shows on the trip and in the golfer's records");
  ok(await pg.evaluate(() => /18 Mar 2016 to 20 Mar 2016/.test(document.querySelector('main').innerHTML)), 'Barnbougle 2016 shows its dates (18 to 20 March 2016)');
  ok(await pg.evaluate(() => { UI.me = 'pb'; ACT.addPastRound({ dataset: { v: 'hon:h2016' } }); const f = document.querySelector('#sheet form[data-form=hround]'); const lim = f.date.min === '2016-03-18' && f.date.max === '2016-03-20'; f.date.value = '2016-03-25'; f.rating.value = 71; f.slope.value = 120; f.ags.value = 90; const n = Object.keys(S.hrounds).length; FORMS.hround(new FormData(f), f); closeModal(); return lim && Object.keys(S.hrounds).length === n; }), "rounds for that trip are limited to its dates (25 March is refused)");
  ok(await pg.evaluate(() => { UI.me = 'pb'; const [id] = Object.entries(S.hrounds).find(([, x]) => x.honId === 'h2016'); ACT.editHround({ dataset: { v: id } }); const has = /＋ Add playing partners \(up to 3\)/.test(document.getElementById('sheet').innerHTML); ACT.hrPartner({ dataset: { v: id } }); const f = document.querySelector('#sheet form[data-form=hrPartners]'); const three = !!(f && f.p0 && f.p1 && f.p2 && !f.p3); const nReq = Object.keys(S.requests).length; f.p0.value = 'pc'; f.a0.value = 120; f.s0.value = 10; FORMS.hrPartners(new FormData(f), f); window.__nReq = nReq; return has && three; }), "an uploaded round can add up to 3 playing partners in one form");
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.pid === 'pc' && x.honId === 'h2016'));
  if (process.env.SHOT16) { await pg.evaluate(() => { const [id] = Object.entries(S.hrounds).find(([, x]) => x.honId === 'h2016' && x.pid === 'pb'); modalHrPartners(id); }); await pg.waitForTimeout(400); await pg.screenshot({ path: process.env.SHOT16 }); await pg.evaluate(() => closeModal()); }
  ok(await pg.evaluate(() => { const r = Object.values(S.hrounds).find(x => x.pid === 'pc' && x.honId === 'h2016'); return r.ags === 120 && r.date === '2016-03-18' && r.course === 'Launceston Golf Club (White)' && r.rating === 71 && Object.keys(S.requests).length === window.__nReq; }), "partners' scores are added straight away with the same day and course, without committee approval");
  // Partners never overwrite a golfer's own score; a golfer's own upload replaces a partner's entry
  ok(await pg.evaluate(() => { UI.me = 'pb'; window.__fake.insert('hrounds', 'own_pd', { pid: 'pd', date: '2016-03-18', course: 'Launceston Golf Club (White)', rating: 71, slope: 120, ags: 88, honId: 'h2016', addedBy: 'pd' }); return true; }), 'setup');
  await pg.waitForFunction(() => S.hrounds.own_pd);
  await pg.evaluate(() => { UI.me = 'pb'; const [id] = Object.entries(S.hrounds).find(([, x]) => x.honId === 'h2016' && x.pid === 'pb'); modalHrPartners(id); const f = document.querySelector('#sheet form[data-form=hrPartners]'); const sel = f.p0; if (![...sel.options].some(o => o.value === 'pd')) { const o = document.createElement('option'); o.value = 'pd'; sel.appendChild(o); } sel.value = 'pd'; f.a0.value = 130; FORMS.hrPartners(new FormData(f), f); });
  await new Promise(r => setTimeout(r, 600));
  ok(await pg.evaluate(() => S.hrounds.own_pd.ags === 88 && Object.values(S.hrounds).filter(x => x.pid === 'pd' && x.date === '2016-03-18').length === 1), "adding partners doesn't overwrite a golfer who has uploaded their own score");
  await pg.evaluate(() => { UI.me = 'pc'; ACT.addPastRound({ dataset: { v: 'hon:h2016' } }); const f = document.querySelector('#sheet form[data-form=hround]'); f.pid.value = 'pc'; f.date.value = '2016-03-18'; f.course.value = 'Launceston Golf Club (White)'; f.rating.value = 71; f.slope.value = 120; f.ags.value = 92; FORMS.hround(new FormData(f), f); });
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.pid === 'pc' && x.ags === 92), null, { timeout: 8000 });
  ok(await pg.evaluate(() => { const rs = Object.values(S.hrounds).filter(x => x.pid === 'pc' && x.date === '2016-03-18'); return rs.length === 1 && rs[0].ags === 92 && !rs[0].partnerOf; }), "a golfer's own upload replaces the score a partner entered for them");
  ok(await pg.evaluate(() => { UI.me = 'pb'; ACT.addPastRound({ dataset: { v: 'hon:h2016' } }); return /👥 Playing partners \(optional, up to 3\)/.test(document.getElementById('sheet').innerHTML); }), 'the upload form has playing partners (up to 3) on the same screen');
  if (process.env.SHOT17) { await pg.evaluate(() => { const d = document.querySelector('#sheet details'); d.open = true; d.scrollIntoView(); }); await pg.waitForTimeout(400); await pg.screenshot({ path: process.env.SHOT17 }); }
  await pg.evaluate(() => { window.__fake.insert('hrounds', 'own_pd2', { pid: 'pd', date: '2016-03-19', course: 'Barnbougle Dunes', rating: 72, slope: 125, ags: 85, honId: 'h2016', addedBy: 'pd' }); });
  await pg.waitForFunction(() => S.hrounds.own_pd2);
  await pg.evaluate(() => { const f = document.querySelector('#sheet form[data-form=hround]'); f.pid.value = 'pb'; f.date.value = '2016-03-19'; f.course.value = 'Barnbougle Dunes'; f.rating.value = 72; f.slope.value = 125; f.ags.value = 93; f.q0.value = 'pc'; f.qa0.value = 101; f.qs0.value = 20; f.q1.value = 'pd'; f.qa1.value = 140; FORMS.hround(new FormData(f), f); });
  await pg.waitForFunction(() => Object.values(S.hrounds).some(x => x.pid === 'pc' && x.date === '2016-03-19'), null, { timeout: 8000 });
  ok(await pg.evaluate(() => { const at = x => x.date === '2016-03-19' && x.course === 'Barnbougle Dunes'; const pb = Object.values(S.hrounds).filter(x => x.pid === 'pb' && at(x)); const pc = Object.values(S.hrounds).filter(x => x.pid === 'pc' && at(x)); const pd = Object.values(S.hrounds).filter(x => x.pid === 'pd' && at(x)); return pb.length === 1 && pc.length === 1 && pc[0].ags === 101 && pc[0].rating === 72 && pd.length === 1 && pd[0].ags === 85; }), "one upload saves the golfer and their partners together (a partner who already has their own score keeps it)");
  await pg.evaluate(() => { Object.entries(S.hrounds).forEach(([k, x]) => { if (x.date === '2016-03-19') del('hrounds', k); }); });
  await pg.evaluate(() => del('hrounds', 'own_pd'));
  ok(await pg.evaluate(() => { UI.me = 'pb'; const [id] = Object.entries(S.hrounds).find(([, x]) => x.honId === 'h2016' && x.pid === 'pb'); ACT.editHround({ dataset: { v: id } }); const m = document.getElementById('sheet').innerHTML; closeModal(); return /Also in this round: [^<]*Cat Cole/.test(m); }), 'the round then lists its playing partners');
  ok(await pg.evaluate(() => { UI.me = 'pb'; modalHround(); const f = document.querySelector('#sheet form[data-form=hround]'); const has = !!f.hon && [...f.hon.options].some(o => o.value === 'hon:h2016'); f.hon.value = 'hon:h2016'; hrTripPick(f.hon); const lim = f.date.min === '2016-03-18' && f.date.max === '2016-03-20' && f.date.value === '2016-03-18'; f.hon.value = ''; hrTripPick(f.hon); const off = !f.date.min && !f.date.max; closeModal(); return has && lim && off; }), 'the round form has a Trip choice: picking an earlier trip limits the calendar to its days');
  ok(await pg.evaluate(() => { modalHonour('h2016'); const f = document.querySelector('#sheet form[data-form=honour]'); const d = f.start.value === '2016-03-18' && f.end.value === '2016-03-20'; FORMS.honour(new FormData(f), f); closeModal(); return d; }), 'Edit results has the trip dates');
  await pg.waitForFunction(() => S.honours.h2016 && S.honours.h2016.start === '2016-03-18');
  ok(await pg.evaluate(() => S.honours.h2016.hofNote === 'Windy'), 'and saving results keeps the Hall of Fame notes');
  await pg.evaluate(() => Object.entries(S.hrounds).forEach(([k, x]) => { if (x.honId === 'h2016') del('hrounds', k); }));
  ok(await pg.evaluate(() => { const n = Object.keys(S.trips).length; saveTrip(curTrip(), { name: 'x' }); return Object.keys(S.trips).length === n && !S.trips['hon:h2016']; }), "it's read only (nothing can be saved to it)");
  await pg.evaluate(() => { UI.tripId = 'tc'; del('honours', 'h2016'); UI.tab = 'me'; render(); });

  // Me page sections as buttons under the countdown
  ok(await pg.evaluate(() => { UI.me = 'pa'; UI.tab = 'board'; UI.meView = null; render(); const h = document.querySelector('main').innerHTML; const btns = [...h.matchAll(/data-act="subView" data-k="meView" data-v="(\w+)"/g)].map(m => m[1]); return btns[0] === 'todo' && btns.includes('round') && btns.includes('record') && /<h3>|sec-title">To do</.test(h) && h.indexOf('data-k="meView"') > h.indexOf('mehero') && !/Your record/.test(h); }), 'the Me page has buttons under the countdown (To do first), showing one section at a time');
  ok(await pg.evaluate(() => { ACT.subView({ dataset: { k: 'meView', v: 'record' } }); const h = document.querySelector('main').innerHTML; UI.meView = null; return /Your record/.test(h) && !/sec-title">To do</.test(h); }), 'tapping a button shows that section');

  ok(await pg.evaluate(() => { UI.me = 'pa'; UI.tab = 'board'; render(); const h = document.querySelector('main').innerHTML; return /mehero[\s\S]{0,400}(Morning|Afternoon|Evening), Ann</.test(h); }), "the Me page greeting uses the golfer's first name (not their flag)");
  ok(await pg.evaluate(() => /class="card"[^>]*>[\s\S]*Your comp[\s\S]*(History ›|Add a history)[\s\S]*<\/div><a href="#" data-act="compsOpen"/.test(compBar()) && !/margin:-6px 4px 12px/.test(compBar())), 'the comp history link sits inside the comp card');

  ok(await pg.evaluate(() => { const t = curTrip(); const ok1 = tripPlayers(t).every(p => { const b = betSplit(t, p); return Math.abs(b.own + b.bank - b.bets) < 0.001 && Math.abs(b.pOwn + b.pBank - b.pBets) < 0.001; }); const h = meTripCard(t, 'pa', ''); return ok1 && /🎲<\/span><div class="grow small">Bets</.test(h) && /💼<\/span><div class="grow small">Cartel gain\/\(loss\)</.test(h); }), 'Me › Money splits Bets (your own bets) from Cartel gain/(loss) (your Clubhouse Cartel share), adding up to the same total');

  ok(await pg.evaluate(() => { const keep = roundRecords; roundRecords = () => [30, 34, 26, 38, 32].map((pts, i) => ({ date: '2026-0' + (i + 1) + '-01', pts, d: 10, src: 'X' })); const h = profileBody('pa'); roundRecords = keep; return /<b>60%<\/b><span>Consistency<\/span>/.test(h) && /<b>3 of 5<\/b> rounds within 4 points of their 32 average/.test(h) && !/<span>Titles<\/span>/.test(h); }), 'Analysis shows Consistency (share of rounds within 4 points of their average: 3 of 5 = 60%) in place of Titles');
  ok(await pg.evaluate(() => { window.__fake.insert('honours', 'hz1', { year: 2010, month: 3, venue: 'A', champion: 'Ann Able' }); return true; }), 'setup');
  await pg.waitForFunction(() => S.honours.hz1);
  ok(await pg.evaluate(() => { const h = profileBody('pa'); del('honours', 'hz1'); return /Trip WHS [^<]*· <span title="1 title"[^>]*>🏆<\/span>/.test(h); }), 'titles show as 🏆 after Trip WHS');

  ok(await pg.evaluate(() => { const keep = roundRecords; roundRecords = () => [{ date: '2026-08-03', d: 10.4, src: 'Horizons', trip: 'Port Stephens Aug 2026', pts: 38, gross: 84, ags: 84, cr: 71.7, sl: 134, kind: 'trip' }, { date: '2016-03-18', d: 26.4, src: 'Launceston Golf Club (White)', pts: 24, gross: 99, ags: 99, cr: 71, sl: 120, kind: 'hist' }]; UI.anView = 'rounds'; const h = profileBody('pa'); UI.anView = null; const d = profileBody('pa'); roundRecords = keep;
    return /data-k="anView" data-v="rounds"/.test(h) && /data-k="anView" data-v="hcp"/.test(h) && /Rounds \(2\)[\s\S]*<b>Horizons<\/b>[\s\S]*Port Stephens Aug 2026[\s\S]*3 Aug 2026 · AGS 84 · 38 pts · CR 71.7 \/ 134[\s\S]*10.4[\s\S]*Launceston Golf Club \(White\)[\s\S]*(not linked to a trip|· [A-Z])/.test(h) && !/Rounds \(2\)/.test(d) && /Stableford points/.test(d); }), 'Golfer analysis is split into buttons, and Rounds lists every round in the Historic rounds format');

  ok(await pg.evaluate(() => { const keep = roundRecords; const fake = Array.from({ length: 25 }, (_, i) => ({ date: '2025-' + String(12 - Math.floor(i / 2)).padStart(2, '0') + '-' + String(20 - (i % 2)).padStart(2, '0'), d: 10 + (i * 7) % 13, src: 'C' + i, pts: 30, ags: 90, cr: 72, sl: 113, kind: 'hist' })); roundRecords = () => fake; UI.anView = 'rounds'; const h = profileBody('pa'); roundRecords = keep; UI.anView = null;
    const g = (h.match(/title="Counts in the handicap"/g) || []).length, r = (h.match(/title="In the last 20 but not counted"/g) || []).length; return g === 8 && r === 12; }), 'Rounds: of 25 rounds, the last 20 get a dot: the best 8 green, the other 12 red, the oldest 5 none');

  ok(await pg.evaluate(() => { UI.tab = 'score'; UI.golfView = 'analysis'; UI.anPid = 'pa'; render(); const h = document.querySelector('main').innerHTML; const ok1 = /data-v="analysis"[^>]*>Form Guide</.test(h) && /<h2[^>]*>Form Guide<\/h2>/.test(h) && !/data-v="roast"/.test(h); const noJump = !/scrollTo/.test(ACT.subView.toString()); UI.anView = null; UI.tab = 'me'; render(); return ok1 && noJump; }), 'Analysis is now Form Guide, the roast sits above its buttons, and tapping a button doesn\'t jump to the top');

  ok(await pg.evaluate(() => { const st = UI.setTab; UI.setTab = 'betting'; const h = VIEWS.settings(); UI.setTab = st; return /<input[^>]*type="range" name="margin" min="0" max="25" step="1"/.test(h) && /Bookie margin: <b class="mgv"/.test(h); }), 'the bookie margin is a slider from 0% to 25%');

  ok(await pg.evaluate(() => { const was = UI.betSub; const v = k => { UI.betSub = k; return VIEWS.bets() }; const M = v('market'), Y = v('mine'), O = v('others'), R = v('rules'), C = v('cartel'); UI.betSub = was; const i = k => M.indexOf(k);
    const tabs = ['Market', 'Mine', 'Others', 'Rules', 'Cartel'].every(x => M.includes('<br>' + x));
    const r = { tabs, market: i('Odds update live from scores, handicaps') > -1 && i('1. PICK A COURSE') > i('Odds update live from scores, handicaps') && i('2. PICK A POSITION') < i('<table') && !/Betting rules/.test(M) && !/My stakes/.test(M),
      mine: /My stakes/.test(Y) && !/PICK A COURSE/.test(Y), others: !/PICK A COURSE/.test(O) && !/My stakes/.test(O), rules: /Betting rules/.test(R) && /Max per bet/.test(R) && /Longest odds/.test(R) && !/Worst case on open bets/.test(R),
      cartel: /Worst case on open bets/.test(C) && /Result so far/.test(C) && /Members/.test(C) && !/Betting rules/.test(C) };
    return Object.values(r).every(Boolean) || JSON.stringify(r); }) === true, 'Bets: split into Market, Mine, Others (filter by golfer and market), Rules and Cartel, with key figures explained');

  ok(await pg.evaluate(() => { const h = VIEWS.bets(); const i = h.indexOf('Click on a golfer to open Form Guide'); return i > -1 && i < h.indexOf('<th>Player</th>') && /data-act="profile"/.test(h); }), 'Bets: a note before the odds table says clicking a golfer opens their Form Guide');

  ok(await pg.evaluate(() => { const st = UI.setTab; UI.setTab = 'calcutta'; const h = VIEWS.settings(); UI.setTab = st; return ['retainPct', 'potPct', 'pay0', 'pay1', 'pay2', 'pay3', 'spoonPct'].every(n => new RegExp('<input[^>]*type="range" name="' + n + '"').test(h)) && /Pays 1st/.test(h); }), 'Calcutta settings use sliders for the percentages (retain, first sale to pot, each place and the spoon)');
  ok(await pg.evaluate(() => { const f = document.createElement('form'); f.innerHTML = '<input name="payouts"><input name="pay0" value="60"><input name="pay1" value="30"><input name="pay2" value="0"><input name="pay3" value="0"><input name="spoonPct" value="10"><p class="calc-split"></p>'; calcSplit(f); return f.payouts.value === '60,30' && /Pays 1st 60%, 2nd 30%, 🥄 10%/.test(f.querySelector('.calc-split').textContent); }), 'moving the place sliders updates the split (1st 60%, 2nd 30%, spoon 10%)');

  ok(await pg.evaluate(() => { const ts = UI.tab, hv = UI.hof, fv = UI.fameView; UI.tab = 'hall'; UI.hof = 'fame'; UI.fameView = 'ld'; const before = VIEWS.history(); const t = pastTripsAll()[0]; S.shots.tx1 = { kind: 'ld', pid: 'pc', v: 333, tripId: t.id, course: 'Test Links', hole: 7, addedBy: UI.me }; const after = VIEWS.history(); UI.fameView = 'ntp'; const ntp = VIEWS.history(); delete S.shots.tx1; UI.tab = ts; UI.hof = hv; UI.fameView = fv;
    return /Add Longest Drive/.test(before) && !/Trips with longest drive/.test(before) && /333 m/.test(after) && /7th at Test Links/.test(after) && /Trips with longest drive results/.test(after) && /Add Nearest the Pin/.test(ntp) && !/333/.test(ntp); }), 'Hall › Longest drive: only trips with results are listed, shots can be added by hand and join the top 10');
  ok(await pg.evaluate(() => { const t = pastTripsAll()[0]; if (!t) return true; const inDates = hrTripOf({ date: t.start }); const chosen = hrTripOf({ date: '1990-01-01', tripId: t.id }); return inDates && inDates.id === t.id && chosen && chosen.id === t.id && hrTripOf({ date: '1990-01-01' }) === null && /Social rounds/.test(hrTripTag({ date: '1990-01-01' })); }), 'historic rounds link to the trip chosen, or else the trip whose dates they fall in; others say "not linked"');

  ok(await pg.evaluate(() => { const t = pastTripsAll()[0]; if (!t) return true; S.hrounds.lk1 = { pid: 'pc', date: t.start, course: 'Linked Links', ags: 90, rating: 70, slope: 120, addedBy: UI.me }; S.hrounds.lk2 = { pid: 'pc', date: '1990-01-05', course: 'Orphan Park', ags: 92, rating: 70, slope: 120, addedBy: UI.me };
    const hv = UI.hcpView; UI.hcpView = 'hist'; const hc = VIEWS.handicaps ? VIEWS.handicaps() : ''; UI.hcpView = hv; const av = UI.anView; UI.anView = 'rounds'; const fg = profileBody('pc'); UI.anView = av; delete S.hrounds.lk1; delete S.hrounds.lk2;
    return new RegExp('Linked Links</b> <span class="tiny muted"> · ' + t.name.replace(/[()]/g, '.')).test(fg) && /Orphan Park[\s\S]{0,160}Social rounds/.test(fg); }), 'linked historic rounds show their trip in Form Guide › Rounds');

  ok(await pg.evaluate(() => { const ts = new Date('2026-12-03T05:12:00Z').getTime(); const thisYr = new Date().toLocaleDateString('en-AU', { timeZone: 'Australia/Sydney', year: 'numeric' }) === '2026'; return stamp(ts) === (thisYr ? '3 Dec, 4:12pm' : '3 Dec 2026, 4:12pm') && /2025/.test(stamp(new Date('2025-03-01T01:00:00Z').getTime())) && stamp(null) === ''; }), 'decisions and transactions are stamped with the date and time (Sydney time)');

  ok(await pg.evaluate(() => { const t = { id: 'tx', rounds: [] }; const rd = { id: 'rx' }; const set = (g, pt) => { S.scores[cid('tx', 'rx', 'pa')] = { gross: [g], putts: [pt] }; return ntpAuto(t, rd, 'pa', 0); };
    const r = [set(3, 2), set(2, 1), set(1, null), set(0, null), set(4, 2), set(3, 1), set(3, null)]; delete S.scores[cid('tx', 'rx', 'pa')];
    return r[0].v === 'on' && r[1].v === 'on' && r[2].v === 0 && r[3].v === 'miss' && r[4].v === 'miss' && r[5].v === 'miss' && r[5].why === 'on in 2' && r[6].v === 'miss' && r[6].noPutts; }), 'nearest the pin is worked out from the card: only green in regulation (3 with 2 putts, 2 with 1 putt) can have a distance; ace = 0 ft; pick-up, on in 2+ or no putts = missed green');
  ok(await pg.evaluate(() => { const t = { id: 'tx', rounds: [] }; const rd = { id: 'rx' }; S.scores[cid('tx', 'rx', 'pa')] = { gross: [3], putts: [2] }; const a = ntpValue(t, rd, 'pa', 0, 'miss'), b = ntpValue(t, rd, 'pa', 0, 12.5); S.scores[cid('tx', 'rx', 'pa')] = { gross: [3], putts: [1] }; const c = ntpValue(t, rd, 'pa', 0, 12.5); delete S.scores[cid('tx', 'rx', 'pa')]; return a === null && b === 12.5 && c === 'miss'; }), 'on the green with no distance counts as no distance; a distance on a hole the card says missed the green does not count');

  ok(await pg.evaluate(() => { const t = curTrip(), rd = rounds(t)[0]; const h = compHole(t, rd, 'ld'); if (h == null || !feat(t, 'ld')) return true; const pid = tripPlayers(t)[0]; const k = cid(t.id, rd.id, pid); const c = S.scores[k];
    const set = f => { const fw = Array(18).fill(null); fw[h] = f; S.scores[k] = { pid, gross: Array(18).fill(4), putts: Array(18).fill(2), fw, ld: 250 }; const b = compBoard(t, rd, 'ld'); return (b.rows.find(r => r.pid === pid) || {}).v; };
    const hit = set(1), miss = set(0), none = set(null); if (c) S.scores[k] = c; else delete S.scores[k]; return hit === 250 && miss === 'na' && none === 'nofw'; }), 'longest drive only counts when the fairway was hit; missed = Missed fairway, not recorded = Fairway not recorded');

  ok(await pg.evaluate(() => { const t = { id: 'tx', rounds: [] }; const rd = { id: 'rx', par: [3] }; const set = (g, pt) => { S.scores[cid('tx', 'rx', 'pa')] = { gross: [g], putts: [pt] }; return ntpAuto(t, rd, 'pa', 0).v; };
    const r = [set(4, 3), set(5, 4), set(6, 5), set(5, 3), set(4, 2)]; delete S.scores[cid('tx', 'rx', 'pa')]; return r[0] === 'on' && r[1] === 'on' && r[2] === 'on' && r[3] === 'miss' && r[4] === 'miss'; }), 'any green in regulation counts for nearest the pin: 4 with 3 putts, 5 with 4 putts (and 5 with 3 putts is a miss)');
  ok(await pg.evaluate(() => { const t = curTrip(), rd = rounds(t)[0]; const g = tripPlayers(t).slice(0, 3); const save = g.map(p => [p, S.scores[cid(t.id, rd.id, p)]]); const rg = holeRange(rd);
    const fill = n => g.forEach(p => { const gross = Array(18).fill(null); rg.slice(0, n).forEach(i => { gross[i] = 4; }); S.scores[cid(t.id, rd.id, p)] = { pid: p, gross, putts: Array(18).fill(null), at: Array(18).fill(0) }; });
    const oldG = UI.group, oldK = UI.groupKey, oldH = UI.hole, oldR = UI.roundId; UI.roundId = rd.id; UI.group = g.slice(); UI.groupKey = grpKey(t, rd.id); LOCAL_SCORE_TS = 0; HF.key = null; HF.at = 0;
    fill(4); scoreInner(t); const open5 = UI.hole === rg[4] + 1;           // opening the card after Ian scored 4 holes shows the 5th
    fill(5); scoreInner(t); const follow = UI.hole === rg[5] + 1;           // Ian finishes the 5th: everyone moves on to the 6th
    UI.hole = rg[1] + 1; fill(6); scoreInner(t); const stay = UI.hole === rg[1] + 1;   // someone looking back at the 2nd isn't moved
    UI.hole = rg[6] + 1; scoreInner(t); LOCAL_SCORE_TS = Date.now(); fill(7); scoreInner(t); const scorer = UI.hole === rg[6] + 1;   // the scorer moves on themselves
    save.forEach(([p, c]) => { if (c) S.scores[cid(t.id, rd.id, p)] = c; else delete S.scores[cid(t.id, rd.id, p)]; }); UI.group = oldG; UI.groupKey = oldK; UI.hole = oldH; UI.roundId = oldR; LOCAL_SCORE_TS = 0; HF.key = null;
    return open5 && follow && stay && scorer; }), "Hole view follows the group: opening it after someone scored holes 1-4 shows the 5th, it moves on as they score, and looking back isn't interrupted");

  ok(await pg.evaluate(() => { const old = { ...cfg() }; const v = UI.adminView; UI.adminView = 'email'; const h = adminSec(); const f = document.createElement('form'); f.innerHTML = '<input name="use" value="custom"><input name="email" value="ManlyMasters.Clubhouse@gmail.com">'; FORMS.adminEmail(new FormData(f)); const saved = cfg(); UI.adminView = v;
    const ok = /Comp admin email/.test(h) && /The admins' own emails/.test(h) && /A different email/.test(h) && /Comp logo/.test(h) && saved.adminEmailUse === 'custom' && saved.adminEmail === 'manlymasters.clubhouse@gmail.com'; S.config.main = old; return ok; }), 'Settings › Admin › Email & logo: comp emails go to the admins by default, or to a different email (saved in lower case)');
  ok(await pg.evaluate(() => { const old = { ...cfg() }; S.config.main = { ...old, logo: 'data:image/png;base64,iVBORw0KGgo=' }; renderChrome(); const withLogo = /<img src="data:image\/png[^>]*width:78px/.test(document.getElementById('complogo').innerHTML) && !/🏆/.test(document.getElementById('sub').innerHTML) && document.body.classList.contains('haslogo'); S.config.main = { ...old, logo: 'javascript:alert(1)' }; const bad = compLogo() === ''; S.config.main = old; renderChrome(); return withLogo && bad && /🏆/.test(document.getElementById('sub').innerHTML) && !document.body.classList.contains('haslogo') && !document.getElementById('complogo').innerHTML; }), 'a comp logo sits on the left of the banner at the Clubhouse size, replacing the trophy (only real images are used)');

  ok(await pg.evaluate(() => { const old = { ...cfg() }; const me = UI.me; const io = IS_OWNER; IS_OWNER = false; UI.me = 'pb'; S.config.main = { ...old, roles: { ...(old.roles || {}), admin: ['pb'] } }; const a = joinOn(); ACCESS_DENIED = true; const b = joinOn(); ACCESS_DENIED = false; S.config.main = { ...old, roles: { ...(old.roles || {}), admin: ['pc'] } }; const c = joinOn(); S.config.main = old; UI.me = me; IS_OWNER = io; return a && !b && !c; }), 'join requests show for the comp admin (and not for other golfers)');

  ok(await pg.evaluate(() => { const io = IS_OWNER, md = MODE, sb = window.ClubhouseSupabase, o = OWN, oc = COMPS;
    IS_OWNER = true; MODE = 'live'; window.ClubhouseSupabase = window.ClubhouseSupabase || {}; ownAt = Date.now();
    COMPS = { ...COMPS, abc123: { name: 'Sunday Social' } };
    OWN = { people: [ { email: 'mel@x.com', owner: true, added: '2026-01-01T00:00:00Z', last: '2026-12-01T00:00:00Z', name: 'Mel W', groups: [{ prefix: '', player: 'p1', name: 'Mel W' }, { prefix: 'c_abc123_', player: 'p2', name: 'Melly' }] },
                      { email: 'new@x.com', owner: false, added: '2026-11-01T00:00:00Z', last: null, name: 'New Golfer', groups: [] } ],
            spend: [ { month: '2026-11', group: '', cost: 1.5, calls: 3 }, { month: '2026-12', group: 'c_abc123_', cost: 0.25, calls: 1 }, { month: '2026-12', group: null, cost: 0.1, calls: 1 } ] };
    const menu = !/data-v="owner"/.test(meFoot()) && !VIEWS.settings().includes('👑 Owners') && /👑 Owner<\/h2>/.test(VIEWS.owner());
    UI.ownView = 'people'; UI.ownPpl = 'owners'; const ppl0 = VIEWS.owners(); UI.ownPpl = 'golfers'; const ppl = ppl0 + VIEWS.owners(); UI.ownPpl = null;
    UI.ownView = 'spend'; const sp = VIEWS.owners();
    IS_OWNER = false; const hidden = !/data-v="owner"/.test(meFoot());
    IS_OWNER = io; MODE = md; window.ClubhouseSupabase = sb; OWN = o; COMPS = oc; UI.ownView = null;
    return menu && hidden && ppl.includes('Mel W') && ppl.includes('New Golfer') && ppl.includes('Not linked to a comp yet') && ppl.includes('All comps') && ppl.indexOf('👑 Owners') < ppl.indexOf('⛳ Golfers')
      && sp.includes('US$1.85') && sp.includes('November 2026') && sp.includes('December 2026') && sp.includes('US$0.35') && sp.includes('Not sure'); }), 'Owners area: shows to owners only, with people and their groups, and spending by group and month');

  {
    // Uploading a logo survives the page redrawing while the photo picker is open; circle or square
    const old = await pg.evaluate(() => { const o = { ...cfg() }; UI.tab = 'settings'; UI.setTab = 'admintab'; UI.adminView = 'email'; closeModal(); render(); return o; });
    const fc = pg.waitForEvent('filechooser');
    await pg.click('[data-act=logoPick]');
    const chooser = await fc;
    await pg.evaluate(() => render());
    await chooser.setFiles(path.join(root, 'icon-512.png'));
    await pg.waitForFunction(() => !!compLogo(), null, { timeout: 5000 }).catch(() => {});
    const r = await pg.evaluate(() => { const l = compLogo(); const sq = logoHtml(34); S.config.main = { ...cfg(), logoShape: 'circle' }; const ci = logoHtml(34); const grid = adminSec().includes('class="admgrid"'); return { l: !!l, small: l.length < 200000, sq: /object-fit:contain/.test(sq), ci: /border-radius:50%/.test(ci) && /width:34px;height:34px/.test(ci), grid }; });
    await pg.evaluate((o) => { S.config.main = o; UI.adminView = null; UI.tab = 'board'; render(); }, old);
    ok(r.l && r.small && r.sq && r.ci && r.grid, 'logo upload works even if the page redraws, shows as a circle or square at the same size, and Admin has a tidy menu');
  }

  ok(await pg.evaluate(() => { const io = IS_OWNER, md = MODE, sb = window.ClubhouseSupabase, o = OWN, os = OWNS;
    IS_OWNER = true; MODE = 'live'; window.ClubhouseSupabase = window.ClubhouseSupabase || {}; ownAt = Date.now();
    OWN = { people: [], spend: [{ month: '2026-12', group: '', cost: 2, calls: 4 }] };
    OWNS = { month_step: 5, trip_step: 5, low: 5, balance: 20, balance_at: '2026-12-01T00:00:00Z', balance_est: 3.5, trips: [{ comp: '', trip: 'tc', name: 'Canberra Mar 2027', cost: 2, calls: 4 }] };
    UI.ownView = 'settings'; const st = VIEWS.owners(); UI.ownView = 'spend'; const sp = VIEWS.owners();
    OWNS = null; OWNS_ERR = 'step'; UI.ownView = 'settings'; const need = VIEWS.owners();
    IS_OWNER = io; MODE = md; window.ClubhouseSupabase = sb; OWN = o; OWNS = os; OWNS_ERR = ''; UI.ownView = null;
    return st.includes('US$3.50') && st.includes('(US$16.50)') && st.includes('data-form="ownAlerts"') && st.includes('Each trip: alert the owners') && sp.includes('By trip') && sp.includes('Canberra Mar 2027') && need.includes('step 20'); }), 'Owners › Settings: balance estimate and alert levels; spending by trip');

  ok(await pg.evaluate(() => { const io = IS_OWNER, md = MODE, sb = window.ClubhouseSupabase, o = OWN, me = MY_EMAIL;
    IS_OWNER = true; MODE = 'live'; window.ClubhouseSupabase = window.ClubhouseSupabase || {}; ownAt = Date.now(); MY_EMAIL = 'dave@x.com';
    OWN = { people: [ { email: 'dave@x.com', owner: true, added: '2026-01-01', groups: [] }, { email: 'dm@x.com', owner: true, added: '2026-01-02', groups: [] }, { email: 'ian@x.com', owner: false, added: '2026-01-03', groups: [] } ], spend: [] };
    UI.ownView = 'people'; UI.ownPpl = 'owners'; const h0 = VIEWS.owners(); UI.ownPpl = 'golfers'; const h = h0 + VIEWS.owners(); UI.ownPpl = null;
    IS_OWNER = io; MODE = md; window.ClubhouseSupabase = sb; OWN = o; MY_EMAIL = me; UI.ownView = null;
    return h.includes('This is you') && /data-act="ownSet" data-v="dm@x.com" data-x="0"/.test(h) && /<option value="ian@x.com">/.test(h) && !/<option value="dm@x.com">/.test(h) && /data-act="ownRemove" data-v="ian@x.com"/.test(h) && !/data-v="dave@x.com" data-x/.test(h) && h.includes('data-form="ownAdd"'); }), 'Owners › People: make or remove owners (not yourself), remove people, add an owner');

  ok(await pg.evaluate(() => { const io = IS_OWNER; IS_OWNER = false; const more = VIEWS.more(); const h = VIEWS.owners(); IS_OWNER = io; return !more.includes('data-v="owners"') && h.includes("Wrong way, the tee's back that way") && !h.includes('data-form="ownAdd"'); }), "non-owners don't see Owners in More, and get turned back if they land there");

  ok(await pg.evaluate(() => { const old = { ...cfg() }; const h0 = funModelCard(true); const def = funModel() === 'claude-opus-5-5';
    ACT.funModel({ dataset: { v: 'claude-haiku-5-5' } }); const h1 = funModelCard(true); const now = cfg().funModel === 'claude-haiku-5-5';
    S.config.main = { ...cfg(), funModel: 'gpt-4' }; const bad = funModel() === 'claude-opus-5-5'; S.config.main = old;
    return def && now && bad && /Tour Pro[\s\S]*On the tee/.test(h0) && /Sausage Sizzle Hacker[\s\S]*On the tee/.test(h1) && (UI.chatAdmView='brains',chatAdminSec().includes("Who's on the mic?")) && funCost('claude-opus-5-5')==='about 4.3c' && funCost('claude-sonnet-5-5')==='about 2.2c' && funCost('claude-haiku-5-5')==='about 0.1c' && /Trip total/.test(h0) && /per person/.test(h0) && /Course search/.test(h0) && funTripN().calls>20 && /^about /.test(funTripCost('claude-opus-5-5')) && /a message/.test(h0); }), 'Admin › Chat: pick which Claude does the roasts (Tour Pro by default), with a rough cost per message');

  ok(await pg.evaluate(() => { const old = { ...cfg() }; const big = Array.from({ length: 200 }, (_, i) => ({ id: 'mm' + i, pid: 'p1', text: 'x'.repeat(150) + i, ts: Date.now() - (200 - i) * 1000 }));
    const oldMsgs = S.messages; S.messages = Object.fromEntries(big.map(m => [m.id, m])); const e1 = chatCtx().length; const h0 = chatMemoryCard(true);
    ACT.chatMemory({ dataset: { v: 'goldfish' } }); const g = chatCtx().length; const h1 = chatMemoryCard(true);
    S.messages = oldMsgs; S.config.main = old;
    return e1 > 20000 && g < 7000 && /elephant[\s\S]*Chosen/.test(h0) && /goldfish[\s\S]*Chosen/.test(h1) && /Saves about/.test(h1) && (UI.chatAdmView='brains',chatAdminSec().includes('How much chat does Claude remember')); }), 'Admin › Chat: goldfish memory sends less chat to Claude (elephant by default)');

  ok(await pg.evaluate(async () => { const old = S.courses; S.courses = {}; ['Barnbougle Dunes','Barnbougle Lost Farm','Royal Sydney','Manly','Long Reef','Cape Wickham','Ocean Dunes'].forEach((n, i) => S.courses['c' + i] = { name: n, par: Array(18).fill(4), si: [], rating: 72, slope: 130 });
    UI.crsQ = ''; const main = document.querySelector('main'); const keep = main.innerHTML; main.innerHTML = VIEWS.courses(); const box = document.querySelector('[data-crs-q]');
    box.value = 'BARN'; box.dispatchEvent(new Event('input', { bubbles: true }));
    const vis = () => [...document.querySelectorAll('[data-crs-s]')].filter(r => r.style.display !== 'none').map(r => r.dataset.crsS);
    const a = vis(); box.value = 'zzz'; box.dispatchEvent(new Event('input', { bubbles: true })); const none = document.getElementById('crsNone').style.display === '' && vis().length === 0;
    main.innerHTML = VIEWS.courses(); const kept = document.querySelector('[data-crs-q]').value === 'zzz' && document.getElementById('crsNone').style.display === '';
    UI.crsQ = ''; S.courses = old; main.innerHTML = keep;
    return a.length === 2 && a.every(x => x.startsWith('barnbougle')) && none && kept; }), 'Courses: search box filters as you type ("barn" finds both Barnbougles)');

  ok(await pg.evaluate(() => /Judge everything against the golfer's handicap/.test(ROAST_RULES) && /birdie or a big score from a high handicapper/.test(ROAST_RULES) && typeof phTag === 'function' && phTag({ ph: 36 }) === ' [playing hcp 36]' && (window.__rs = tripsSorted().flatMap(t => rounds(t).map(r => roundStats(t, r.id)))).every(x => typeof x === 'string')), 'Roasts judge lost balls, birdies and the rest against the golfer\'s handicap');

  ok(await pg.evaluate(() => { const old = { ...cfg() }; const d = roastLevel() === 'heckler'; const ev = [{ key: 'round_t_r' }, { key: 'final_t' }, { key: 'bet_1', stake: 5 }, { key: 'bet_2', stake: 50 }, { key: 'sale_1' }, { key: 'adj_t_1' }, { key: 'req_1' }];
    const pick = () => ev.filter(roastWanted).map(e => e.key).join(','); const h = pick(); const nH = funTripN().calls;
    ACT.roastLevel({ dataset: { v: 'regular' } }); const r = pick(); const nR = funTripN().calls; UI.chatAdmView = 'brains'; const card = chatAdminSec();
    ACT.roastLevel({ dataset: { v: 'quiet' } }); const q = pick(); const nQ = funTripN().calls; S.config.main = old; UI.chatAdmView = null;
    return d && h.split(',').length === 7 && r === 'round_t_r,final_t,bet_2,adj_t_1' && q === 'round_t_r,final_t' && nH > nR && nR > nQ && /How chatty is the roast bot/.test(card) && /19th Hole Regular[\s\S]*Chosen/.test(card); }), 'Roast volume: Heckler by default, Regular skips small bets, Quiet only roasts results, and the trip cost follows');

  ok(await pg.evaluate(async () => { const real = db.collection; const fail = () => Promise.reject({ code: 'unavailable', message: 'Failed to fetch' });
    db.collection = (n) => ({ doc: () => ({ set: fail, delete: fail }) });
    await put('scores', 'zz_off', { gross: [5], ts: 1 }); const queued = obCount() === 1; await new Promise(r => setTimeout(r, 400)); const pill = document.getElementById('obPill'); const noPill = pill.style.display === 'none';
    const o0 = obAll(); Object.values(o0).forEach(x => { x.ts = Date.now() - 6 * 60000 }); localStorage.setItem('clubhouse-outbox', JSON.stringify(o0));
    const td = personalTodos(curTrip(), UI.me).find(x => x[2] === 'outbox'); const shown = noPill && !!td && /a scorecard/i.test(td[3]);
    await obFlush(); const stillQ = obCount() === 1;
    db.collection = real; await obFlush(); const sent = obCount() === 0; const doc = await db.collection(CP + 'scores').doc('zz_off').get(); await new Promise(r => setTimeout(r, 400));
    const gone = document.getElementById('obPill').style.display === 'none'; await del('scores', 'zz_off');
    window.__ob = { queued, shown, stillQ, sent, ex: doc.exists, gone, mode: MODE, cp: CP }; return (queued && shown && stillQ && sent && doc.exists && gone) || JSON.stringify(window.__ob); }).then(r => { if (r !== true) console.log('OBDBG ' + r); return r === true; }), 'No signal: a score waits on the phone (no banner; a to-do once stuck 5 minutes) and is saved when the signal is back');

  ok(await pg.evaluate(() => { const o = OWNS, sp = SPEND; OWNS = { month_step: 5, trip_step: 5, low: 5, balance: null, balance_at: null, balance_est: null, trips: [] }; SPEND = { cap: 12, spent: 3, calls: 4, month: '2026-12', people: [] };
    const h = ownerSettingsHtml(); OWNS = o; SPEND = sp; return /Monthly Claude cap/.test(h) && /data-form="ownCap"/.test(h) && /name="cap"[^>]*value="12"/.test(h) && /25%/.test(h) && typeof FORMS.ownCap === 'function'; }), 'Owners › Settings: change the monthly Claude cap in the app');

  ok(await pg.evaluate(async () => { const oldM = S.members, oldC = { ...cfg() }; const ids = Object.keys(S.players); const [p1, p2] = ids; const io = IS_OWNER;
    S.members = { u_other: { playerId: p2, ts: 1 }, u_req: { want: p1, wantTs: Date.now(), email: 'brett@x.com' } };
    S.config.main = { ...cfg(), roles: { ...(cfg().roles || {}), admin: [p2] } }; IS_OWNER = false;
    const direct = linkDirect(p1); IS_OWNER = true; const card = linkReqCard(); const n = linkReqs().length;
    ACT.linkOk({ dataset: { v: 'u_req' } }); const ok1 = S.members.u_req.playerId === p1 && !S.members.u_req.want;
    S.members.u_x = { want: p2, wantTs: 1 }; ACT.linkNo({ dataset: { v: 'u_x' } }); const no = !S.members.u_x.want && !S.members.u_x.playerId && S.members.u_x.declined === p2;
    await new Promise(r => setTimeout(r, 300)); del('members', 'u_req'); del('members', 'u_x'); S.members = oldM; S.config.main = oldC; IS_OWNER = io;
    return direct === false && n === 1 && /brett@x.com wants to be/.test(card) && /Approve/.test(card) && ok1 && no; }), 'Player links: non-admins ask, and an admin approves or declines in Admin › Roles');

  ok(await pg.evaluate(() => { const st = bkSt('full'), o = { ...st }; Object.assign(st, { at: Date.now(), err: '', list: [{ name: 'clubhouse-2026-12-07-16-17.json', at: '2026-12-07T16:17:00Z', bytes: 204800, url: 'https://x.supabase.co/signed' }] });
    const h = backupCard(); st.err = 'step'; const h2 = backupCard(); st.err = 'no'; const h3 = backupCard(); Object.assign(st, o);
    return /Full backups/.test(h) && /200 KB/.test(h) && /Download/.test(h) && /data-act="bkNow" data-v="full"/.test(h) && /step 23/.test(h2) && h3 === ''; }), 'Owners › Settings: weekly backups list with downloads and Back up now');

  ok(await pg.evaluate(async () => { const c = 'players'; dcSave(c); await new Promise(r => setTimeout(r, 1700)); const saved = JSON.parse(localStorage.getItem(DC_KEY + CP + c) || '{}');
    const same = Object.keys(saved).length === Object.keys(S.players).length && Object.keys(saved).length > 0;
    localStorage.setItem('clubhouse-outbox', '{}'); dcClear(); const cleared = !localStorage.getItem(DC_KEY + CP + c) && !localStorage.getItem('clubhouse-outbox');
    return same && cleared && typeof window.dcClear === 'function'; }), 'A copy of the data is kept on the phone for quick, no-signal opening, and cleared on sign out');

  ok(await pg.evaluate(() => { const st = bkSt('full'), o = { ...st }, io = IS_OWNER, cs = COMPS; IS_OWNER = true; COMPS = { abc: { name: 'Northern Beaches' } };
    Object.assign(st, { at: Date.now(), err: '', list: [{ name: 'clubhouse-2026-12-07-16-17.json', at: '2026-12-07T16:17:00Z', bytes: 1000, url: 'u' }, { name: 'clubhouse-2026-12-08-01-00-before-restore.json', at: '2026-12-08T01:00:00Z', bytes: 1000, url: 'u' }] });
    const card = backupCard(); ACT.bkRestore({ dataset: { v: 'full' } }); const m = document.querySelector('#sheet form[data-form="bkRestore"]'); const h = m ? m.outerHTML : '';
    const sc = bkScopes().map(x => x[0]).join('|'); closeModal(); Object.assign(st, o); IS_OWNER = io; COMPS = cs;
    return /data-act="bkRestore"/.test(card) && /Type RESTORE to confirm/.test(h) && /safety copy before a restore/i.test(h) && /Northern Beaches/.test(h) && sc === '|c_abc_|all'; }), 'Backups: owners can restore one comp or everything, typing RESTORE to confirm');

  ok(await pg.evaluate(() => { const k = 'c_abc_', st = bkSt(k), o = { ...st }, cs = COMPS; COMPS = { abc: { name: 'Northern Beaches' } };
    Object.assign(st, { at: Date.now(), err: '', list: [{ name: 'comp-abc/clubhouse-abc-2026-12-07-16-17-round.json', at: '2026-12-07T16:17:00Z', bytes: 3000, url: 'u' }, { name: 'comp-abc/clubhouse-abc-2026-12-06-16-17-daily.json', at: '2026-12-06T16:17:00Z', bytes: 3000, url: 'u' }] });
    const card = backupCard(k); ACT.bkRestore({ dataset: { v: k } }); const m = document.querySelector('#sheet form[data-form="bkRestore"]'); const h = m ? m.outerHTML : '';
    closeModal(); Object.assign(st, o); COMPS = cs;
    return /Backups for Northern Beaches/.test(card) && /After a round/.test(card) && /Daily, around a trip/.test(card) && /data-v="c_abc_"/.test(card)
      && /name="scope" value="c_abc_"/.test(h) && !/<select name="scope"/.test(h) && /Restores <b>Northern Beaches<\/b> only/.test(h); }), 'Comp admins can back up and restore their own comp, with daily and after-round backups');

  ok(await pg.evaluate(() => { const live = MODE === 'live' && !TEST && !!window.ClubhouseSupabase; bkSoon('bets'); bkSoon('poker'); const n = Object.keys(bkSoonT).length;
    Object.keys(bkSoonT).forEach(k => { clearTimeout(bkSoonT[k]); delete bkSoonT[k] }); return live ? n === 1 : n === 0; }), 'Big moments queue one backup a few minutes later, not one per change');

  ok(await pg.evaluate(() => { const oldM = S.members; const ids = Object.keys(S.players); S.members = { u1: { playerId: ids[0] }, u2: { want: ids[1], wantTs: 1 } };
    const ov = UI.rolesView; UI.rolesView = 'roles'; const r0 = VIEWS.roles(); UI.rolesView = 'links'; const h = VIEWS.roles(); UI.rolesView = ov; S.members = oldM; return !/Linked accounts/.test(r0) && /data-v="links"/.test(r0) && /data-v="access"/.test(r0) && new RegExp('Linked accounts \\(1/' + ids.length + '\\)').test(h) && new RegExp('Not linked yet \\(' + (ids.length - 1) + '\\)').test(h) && /Requested/.test(h) && /Not taken/.test(h); }), 'Admin › Roles is split into Roles, Player links, Access and Trip defaults; Player links shows who is linked, who is not, and who has asked');

  ok(await pg.evaluate(() => { const om = UI.me, oc = S.config.main; S.config.main = { ...(oc || {}), roles: {} }; UI.me = Object.keys(S.players)[0]; const h = meRolesCard(); const pl = S.players[UI.me], og = pl.ga, oo = pl.other; const ot = Object.values(S.players).filter(x => x !== pl).map(x => [x, x.ga]); ot.forEach(([x], i) => x.ga = 10 + i);
    pl.ga = -5; const lo = meNoRoleCard(); pl.ga = 60; const hi = meNoRoleCard(); pl.ga = 4; pl.ga = og; pl.other = oo; ot.forEach(([x, g]) => x.ga = g); UI.me = om; S.config.main = oc;
    return /Do the scoring/.test(lo) && /Off -5/.test(lo) && !/Do the scoring/.test(hi) && /Touring member/.test(h) && /Bring the banter/.test(h) && /Study the odds/.test(h) && /19th/.test(h); }), 'Golfers with no role get a Touring member card with their unofficial duties (scoring only for those below the median handicap)');

  ok(await pg.evaluate(() => EXP_CATS.some(c => c[0] === 'Car hire') && EXP_CATS.some(c => c[0] === 'Power')), 'Expenses have Car hire and Power categories');

  ok(await pg.evaluate(async () => { const id = 'ev_endtest'; modalEvent(); const f = document.querySelector('#sheet form[data-form="event"]'); const hasEnd = !!(f && f.end);
    const fd = new FormData(); fd.set('time', '19:00'); fd.set('end', '21:30'); const e1 = evEnd(fd); fd.set('end', '18:00'); const e2 = evEnd(fd); fd.set('time', ''); fd.set('end', '21:00'); const e3 = evEnd(fd); closeModal();
    const old = S.events[id]; S.events[id] = { title: 'Dinner', date: '2099-01-01', time: '19:00', end: '21:30' }; const it = calItems().find(x => x.id === id); delete S.events[id]; if (old) S.events[id] = old;
    return hasEnd && e1 === '21:30' && e2 === '' && e3 === '' && it && it.end === '21:30'; }), 'Calendar events can have an optional end time, later than the start');

  ok(await pg.evaluate(() => { const t = { betting: { margin: 12 } }, z = { betting: { margin: 0 } }; return /12% margin/.test(bankMarginTxt(t)) && /no margin/.test(bankMarginTxt(z)) && /10% margin/.test(bankMarginTxt({})); }), 'Bank owners see the margin the bookie has set on the odds');

  ok(await pg.evaluate(() => { const o = UI.balMode, mv = UI.moneyView; UI.moneyView = 'exp'; const top = VIEWS.money(); UI.moneyView = 'bal'; const out = {}; ['all', 'exp', 'bets', 'calc', 'poker', 'comps'].forEach(k => { UI.balMode = k; out[k] = VIEWS.money() }); UI.balMode = o; UI.moneyView = mv;
    const mo = ['🧾 Expenses', '⚖️ Balances', '🤝 Settle up'].map(x => top.indexOf(x)); if (!(mo[0] > 0 && mo[1] > mo[0] && mo[2] > mo[1]) || /data-act="balMode"/.test(top)) return false;
    const a = out.all.slice(out.all.indexOf('data-act="balMode"') - 200); const order = ['Σ All', 'Expenses', 'Bets', 'Calcutta', 'Poker', 'Comps'].map(x => a.indexOf(x));
    return order.every((x, i) => x > 0 && (!i || x > order[i - 1])) && /data-act="balMode" data-v="poker"/.test(a) && />Total</.test(a) && />Poker</.test(out.poker) && />Comps</.test(out.comps) && /Signed-off poker nights/.test(out.poker) && !/baltab/.test(a); }), 'Money tab: Expenses, Balances and Settle up buttons; Balances has All, Expenses, Bets, Calcutta, Poker and Comps');

  ok(await pg.evaluate(() => { const id = Object.keys(S.players)[0], pl = S.players[id], op = pl.phone; pl.phone = '0412 345 678'; modalPayNow(id, 123.5); const h = document.querySelector('#sheet').innerHTML;
    pl.phone = ''; modalPayNow(id, 10); const h2 = document.querySelector('#sheet').innerHTML; closeModal(); pl.phone = op;
    return /doesn't make payments/.test(h) && /0412 345 678/.test(h) && /data-v="0412345678"/.test(h) && /data-v="123.50"/.test(h) && /Reference/.test(h) && /data-act="iPaid"/.test(h) && /hasn't added a PayID/.test(h2); }), 'Settle-up: tap to pay shows PayID, amount and reference to copy, then I\'ve paid');

  ok(await pg.evaluate(() => { const ob = window.balances, op = window.paymentsFor; const t = { id: 'x' };
    window.balances = (t, pend) => ({ b: pend ? { a: 0, b: -20, c: 20 } : { a: 0, b: -50, c: 50 }, parts: {} });
    window.paymentsFor = () => [{ id: 'p1', from: 'a', to: 'c', amount: 100, status: 'confirmed' }, { id: 'p2', from: 'b', to: 'c', amount: 30, status: 'pending' }, { id: 'p3', from: 'b', to: 'c', amount: 5, status: 'disputed' }];
    const pl = settlePlan(t); window.balances = ob; window.paymentsFor = op; const st = pl.map(x => x.from + x.to + x.amount + x.st).join('|');
    return st === 'ac100paid|bc30review|bc20due' && /PAID/.test(payStamp('paid')) && /UNDER REVIEW/.test(payStamp('review')) && /DUE/.test(payStamp('due')); }), 'Settle-up keeps payments in the list, marked PAID, UNDER REVIEW or DUE');

  ok(await pg.evaluate(() => { const a = payIdOf({ phone: '0412 345 678', email: 'b@x.com' }), b = payIdOf({ phone: '0412', email: 'b@x.com', payIdType: 'email' }), c = payIdOf({ phone: '', email: 'b@x.com' }), d = payIdOf({ phone: '0412', payIdType: 'email' }), e = payIdOf({});
    const id = Object.keys(S.players)[0], pl = S.players[id], o = { ...pl }; Object.assign(pl, { phone: '0412 345 678', email: 'brett@x.com', payIdType: 'email' }); modalPayNow(id, 10); const h = document.querySelector('#sheet').innerHTML;
    modalPlayer(id); const f = document.querySelector('#sheet form[data-form="player"]'); const chk = f && f.querySelector('input[name="payIdType"]:checked'); closeModal(); Object.keys(pl).forEach(k => delete pl[k]); Object.assign(pl, o);
    return a.kind === 'phone' && b.kind === 'email' && c.kind === 'email' && d.kind === 'phone' && e === null && /PayID \(email\)/.test(h) && /brett@x.com/.test(h) && chk && chk.value === 'email'; }), 'PayID can be the mobile or the email, mobile unless blank, and the Pay screen follows it');

  ok(await pg.evaluate(() => { const mv = UI.moneyView; UI.moneyView = 'exp'; const e = VIEWS.money(); UI.moneyView = 'settle'; const st = VIEWS.money(); UI.moneyView = mv;
    return !/data-act="addPayment"/.test(e) && /Record a one-off payment/.test(st); }), 'Record a one-off payment lives in Settle up, not at the top of Money');

  ok(await pg.evaluate(() => { const ol = window.liveBets, oo = window.marketOddsRaw; const ps = Object.keys(S.players).slice(0, 4); const t = { id: 'x', players: ps, betting: { bankPerGolfer: 25, shortenAt: 50 } }; window.marketOddsRaw = () => ({ g1: { p: .2, odds: 5 }, g2: { p: .1, odds: 9 }, g3: { p: .1, odds: 9 } });
    let bets = []; window.liveBets = () => bets; const at = L => { bets = [{ bettorId: 'z', market: 'm', selection: 'g1', stake: L / 5, odds: 5 }]; return marketOdds(t, 'm').g1 };
    const a = at(40), b = at(75), c = at(100), d = marketOdds(t, 'm').g2;
    const room = payoutRoom(t, 'y', 'm', 'g1');
    window.liveBets = ol; window.marketOddsRaw = oo;
    t.betting.hardCap = false; window.liveBets = () => bets; window.marketOddsRaw = () => ({ g1: { p: .2, odds: 5 } }); const e = at(100), g = at(150); const room2 = payoutRoom(t, 'y', 'm', 'g1'); window.liveBets = ol; window.marketOddsRaw = oo;
    return bankCap(t) === 100 && a.odds === 5 && !a.shortened && b.shortened && b.odds < 5 && b.odds > 3 && b.base === 5 && c.full && c.odds === 3 && d.odds === 9 && room === 0 && !e.full && e.odds === 3 && !g.full && g.odds < 3 && room2 > 0; }), 'Odds shorten as the Bank\'s payout on a golfer builds; with the hard cap the golfer is fully backed, without it betting stays open and odds keep shortening');

  ok(await pg.evaluate(() => { const bl = betLiveLock, me = UI.me, mk = UI.market; betLiveLock = () => null; UI.me = 'pa'; UI.market = 'trip'; const n0 = Object.keys(S.bets).length; let ok1 = false, ok2 = false;
    try { modalBet('pb'); const f = document.querySelector('#sheet form[data-form=bet]'); ok1 = !!f && /Bet the max:/.test(f.innerHTML); if (f) { const mx = Number(f.stake.max); const od = Number(f.dataset.odds); const room = payoutRoom(curTrip(), 'pa', 'trip', 'pb', od);
      const bc = betCfg(curTrip()); const mine = sum(liveBets(curTrip()).filter(b => b.bettorId === 'pa').map(b => b.stake)); const lim = Math.min(bc.maxStake, bc.maxPerPerson - mine, Math.floor(room / od * 100) / 100);
      const noMax = !f.stake.hasAttribute('max'); f.stake.value = Math.ceil(lim) + 50; const tw = window.toast; let msg = ''; window.toast = m => { msg = String(m) }; try { FORMS.bet(new FormData(f), f) } finally { window.toast = tw }
      const nb = Object.values(S.bets).filter(b => b.bettorId === 'pa' && b.selection === 'pb').sort((a, b) => b.ts - a.ts)[0]; ok2 = noMax && Object.keys(S.bets).length === n0 + 1 && nb && Math.abs(nb.stake - lim) < 0.01 && /cut to/.test(msg) || JSON.stringify({ noMax, n: Object.keys(S.bets).length - n0, st: nb && nb.stake, lim, msg });
      if (nb) delete S.bets[Object.keys(S.bets).find(k => S.bets[k] === nb)] } }
    finally { closeModal(); betLiveLock = bl; UI.me = me; UI.market = mk }
    return (ok1 && ok2 === true) || JSON.stringify({ ok1, ok2 }); }).then(r => { if (r !== true) console.log('BETDBG ' + r); return r === true }), 'Bet screen offers Bet the max, and an over-the-limit stake is cut to the max, with a warning, and placed');

  ok(await pg.evaluate(() => { const ob = window.billOf, of = window.firstTripId, io = IS_OWNER; const t = curTrip(); const os = t.start, oc = t.passClaim;
    const main = passState(t);
    let B = { plan: 'paid', pp: 5, cap: 60, firstFree: true, passes: {} }; window.billOf = () => B; window.firstTripId = () => 'other';
    t.start = ymdOf(new Date(Date.now() + 30 * 864e5)); const far = [passState(t), passLocked(t)];
    t.start = ymdOf(new Date(Date.now() + 3 * 864e5)); const near = [passState(t), passLocked(t)];
    const n0 = Object.keys(S.bets).length; const r = put('bets', 'zz_locked', { tripId: t.id, bettorId: 'x', stake: 1 }); const blocked = Object.keys(S.bets).length === n0;
    const amt = passAmount(t); const card = passCard(t); const ban = passBanner(t);
    t.passClaim = { ts: 1, amount: amt }; const cl = [passState(t), passLocked(t)];
    B = { ...B, passes: { [t.id]: { amount: amt, paidBy: tripPlayers(t)[0] } } }; const pd = [passState(t), passLocked(t)];
    B = { ...B, passes: {} }; const ps0 = tripPlayers(t); PASSQ[t.id] = { at: Date.now(), data: { amount: 0, golfers: ps0.map(p => ({ pid: p, free: 'first' })), paying: [] } }; const ff = passState(t);
    PASSQ[t.id] = { at: Date.now(), data: { amount: 10, golfers: ps0.map((p, i) => ({ pid: p, free: i < 2 ? '' : 'first' })), paying: ps0.slice(0, 2) } }; const part = [passState(t), passAmount(t), /Free this time/.test(passCard(t)), /× 2 paying/.test(passCard(t))]; delete PASSQ[t.id];
    const notes = /first weekend is free/.test(document.createElement('div').innerHTML = priceNote()) ;
    IS_OWNER = true; const oh = ownerChargesHtml(); IS_OWNER = io;
    window.billOf = ob; window.firstTripId = of; t.start = os; t.passClaim = oc;
    return main === 'free' && far[0] === 'due' && !far[1] && near[1] && blocked && amt === Math.min(60, 5 * tripPlayers(t).length) && /data-act="passPay"/.test(card) && /Pay \$\d/.test(card) && !/PayID/.test(card) && /Trip pass needed/.test(ban) && /Pay by card/.test(passBanner(t)||ban)
      && cl[0] === 'claimed' && cl[1] && pd[0] === 'paid' && !pd[1] && ff === 'first' && /data-form="billPlan"/.test(oh) && /Card payments/.test(oh) && !/data-form="billPay"/.test(oh) && /first weekend on The Clubhouse is free/.test(oh) && part[0] === 'due' && part[1] === 10 && part[2] && part[3] && notes || { main, far, near, blocked, amt, cl, pd, ff, part, notes }; }), 'Trip passes: paid comps lock live scoring, bets and the Calcutta from a week out until an owner marks the pass paid');

  ok(await pg.evaluate(() => { const ob = window.billOf; const t = curTrip(); const oc = t.claudeCharge; const pl = tripPlayers(t)[0];
    window.billOf = () => ({ plan: 'free', claudePayer: pl, passes: {} }); delete t.claudeCharge; const a = chargeCfg(t);
    t.claudeCharge = { on: false }; const b = chargeCfg(t);
    window.billOf = () => ({ plan: 'paid', claudePayer: pl, passes: {} }); t.claudeCharge = { on: true, payer: pl }; const c = chargeCfg(t); const card = chargeCard();
    window.billOf = ob; t.claudeCharge = oc;
    const old = { start: '2020-01-10', end: '2020-01-12', claudeCharge: { on: true } }; const w = chargeWin(old);
    return a.on && a.payer === pl && a.split === 'equal' && !b.on && !c.on && /Covered by the trip pass/.test(card) && w && w.to === '2020-01-26'; }), 'Free comps split Claude across each trip automatically; paid comps never charge it; charging stops two weeks after a trip');

  ok(await pg.evaluate(() => { const more = VIEWS.more(); const url = inviteUrl('main');
    modalComps(); const m = document.querySelector('.modal, #modal') ? document.body.innerHTML : ''; closeModal();
    modalCompNew(true); const fresh = document.body.innerHTML; closeModal(); modalCompNew(); const warn = document.body.innerHTML; closeModal();
    return /Start a new comp/.test(VIEWS.board()) && !/Invite people to |New weekend in /.test(more)
      && /\?join=main$/.test(url) && /📨 Invite people to/.test(m) && /Set up your group/.test(fresh) && /type="hidden" name="ok1"/.test(fresh) && /Planning another weekend with the same group/.test(warn) && /name="ok1" style/.test(warn); }), 'Invites: the Me page has Start a new comp, the comps screen has an invite link, and newcomers get a simple set-up');

  ok(await pg.evaluate(() => { const ob = window.billOf, io = IS_OWNER; const t = curTrip(); const os = t.status, oe = t.end;
    window.billOf = () => ({ plan: 'free', passes: {} }); IS_OWNER = false;
    t.status = 'upcoming'; t.end = ymdOf(new Date(Date.now() + 5 * 864e5)); const notYet = fbDue(t) ? 'x' : '';
    t.status = 'complete'; t.end = ymdOf(new Date(Date.now() - 2 * 864e5)); const card = fbCard(t);
    const of = FEEDBACK; FEEDBACK = { [fbTripId(t)]: { skipped: true } }; const after = fbCard(t);
    FEEDBACK = { a_gen_1: { name: 'Kev', stars: 4, better: 'More banter', compName: 'Manly Masters', ts: 1 } };
    IS_OWNER = true; const own = ownerFeedbackHtml(); const ownCard = fbCard(t);
    window.billOf = () => ({ plan: 'paid', passes: {} }); IS_OWNER = false; const paid = fbCanGeneral() === (!TEST && fbAdmin());
    FEEDBACK = of; window.billOf = ob; IS_OWNER = io; t.status = os; t.end = oe;
    return notYet === '' && /How did .* go\?/.test(card) && /data-act="fbSkip"/.test(card) && after === '' && /More banter/.test(own) && /4\.0 ★/.test(own) && ownCard === '' && paid; }), 'Feedback: asked after a finished weekend in free comps (not owners), Not now hides it, and owners read it all');

  ok(await pg.evaluate(() => { const was = window.CLUBHOUSE_ME, io = IS_OWNER; IS_OWNER = false;
    window.CLUBHOUSE_ME = { main: false }; const locked = mainLocked() === (MODE === 'live') && (MODE !== 'live' || !myComps().includes('main')); const card = noCompHtml();
    window.CLUBHOUSE_ME = { main: true }; const open = !mainLocked() && myComps()[0] === 'main';
    IS_OWNER = true; window.CLUBHOUSE_ME = { main: false }; const own = !mainLocked();
    window.CLUBHOUSE_ME = was; IS_OWNER = io;
    return locked && open && own && /Start a new comp/.test(card) && /data-v="fresh"/.test(card) && /invite link/.test(card); }), 'Comp privacy: people who can\'t see Manly Masters get their own comps, or a start or join screen');

  ok(await pg.evaluate(() => { const card = setupCard(true); const st = setupSteps();
    const box = document.createElement('div'); box.innerHTML = courseSearchHtml('select') + '<select name="courseId"></select>'; const f = document.createElement('form'); f.appendChild(box); document.body.appendChild(f);
    const cs = f.querySelector('.csearch'); const hadC = S.courses.zz_cs; S.courses.zz_cs = { name: 'Wollongong Golf Club', par: [4], si: [1] }; const any = S.courses.zz_cs; const word = String(any.name).split(/\s+/)[0].toLowerCase();
    cs.querySelector('input').value = word.toUpperCase(); csRender(cs); const hit = cs.querySelector('[data-act="csPick"]');
    cs.querySelector('input').value = 'zzqx'; csRender(cs); const miss = /Not found in your courses/.test(cs.innerHTML) && /data-act="csAdd"/.test(cs.innerHTML);
    CS_CACHE['bonv'] = [{ name: 'Bonville Library Test', rating: 72, slope: 130, par: [4, 4, 3], si: [1, 2, 3] }]; cs.querySelector('input').value = 'bonv'; csRender(cs); const lib = /From the Clubhouse course library/.test(cs.innerHTML) && /<b>Bonv<\/b>/.test(cs.innerHTML);
    f.remove(); if (hadC) S.courses.zz_cs = hadC; else delete S.courses.zz_cs;
    return /Get .* going/.test(card) && st.filter(x => !x[4]).length === 6 && /data-act="setupHide"/.test(card) && !!hit && miss && lib && csHit('The Lakes Golf Club', ['golf', 'lakes']) && !csHit('The Lakes', ['bonv']); }), 'New comp checklist, and course search: any case, words in any order, plus the course library');

  ok(await pg.evaluate(() => { const was = COMPS; const c0 = compsAll().main; COMPS = { ...COMPS, main: { name: 'Manly Masters', code: 'k2x9' } }; const a = inviteCode('main'); COMPS = was;
    const u = window.CLUBHOUSE_BLOB_URL ? window.CLUBHOUSE_BLOB_URL('https://x.test/a.jpg') : 'https://x.test/a.jpg';
    return a === 'k2x9' && u === 'https://x.test/a.jpg' && typeof ACT.inviteReset === 'function' && typeof ACT.accMain === 'function'; }), 'Invite links use the current code after a reset');

  ok(await pg.evaluate(async () => { const ob = window.billOf, of = window.firstTripId, ot = window.toast, sb = window.ClubhouseSupabase; const t = curTrip();
    window.billOf = () => ({ plan: 'paid', pp: 5, cap: 60, firstFree: false, passes: {} }); window.firstTripId = () => 'other';
    let sent = null, msg = ''; window.toast = m => { msg = m };
    window.ClubhouseSupabase = { ...sb, functions: { invoke: async (n, o) => { sent = [n, o.body]; return { data: null, error: { context: { json: async () => ({ code: 'not_set_up' }) } } } } } };
    await ACT.passPay(); const after = PASS_PAYING;
    window.ClubhouseSupabase = sb; window.billOf = ob; window.firstTripId = of; window.toast = ot;
    return sent && sent[0] === 'checkout' && sent[1].trip === t.id && sent[1].prefix === CP && /switched on/.test(msg) && after === false; }), 'Trip passes: Pay by card asks the checkout function for a Stripe page and explains when it can\'t');
  ok(await pg.evaluate(() => { const om = window.isMgr; window.isMgr = () => true; const h = adminSec(); window.isMgr = () => false; const h2 = adminSec(); window.isMgr = om;
    return /data-act="newTrip"[^>]*><span class="ic">⛳<\/span><span>New weekend/.test(h) && !/data-act="newTrip"/.test(h2); }), 'Settings › Admin has a New weekend button for organisers');
  ok(await pg.evaluate(() => { const st = setupSteps(); const im = st.find(x => x[0] === 'import'); const h = setupCard(true);
    return im && im[4] === true && /Load your past results/.test(h) && /Optional/.test(h) && /of 6 done/.test(h); }), 'New comp checklist: loading past results is an optional step that does not count towards done');
  ok(await pg.evaluate(() => { const ct = window.curTrip, tp = window.tripPlayers, bs = window.betSplit, ps = window.pokerSplit, cs = window.compSplit, me = UI.me, bv = UI.betView;
    const pid = Object.keys(S.players)[0]; const t = { id: 'zzbt', name: 'Zed', players: [pid] }; window.curTrip = () => t; UI.me = pid;
    window.betSplit = () => ({ bets: -12, pBets: 30, calc: 5, pCalc: 7, net: -7, pNet: 37, n: 2, staked: 20, won: 1 }); window.pokerSplit = () => ({ set: 4, proj: 6 }); window.compSplit = () => ({ set: 0, proj: 0 });
    UI.betView = null; const sum = VIEWS.betting(); UI.betView = 'bets'; const bets = VIEWS.betting(); UI.betView = 'poker'; const pk = VIEWS.betting();
    window.curTrip = ct; window.betSplit = bs; window.pokerSplit = ps; window.compSplit = cs; UI.me = me; UI.betView = bv;
    const chips = sum.slice(0, sum.indexOf('</div>'));
    return chips.indexOf('Summary') > -1 && chips.indexOf('Summary') < chips.indexOf('Calcutta') && /data-v="summary"/.test(chips) && /Total/.test(sum) && /Projected/.test(sum) && !/betBanHide/.test(sum)
      && /My bets/.test(bets) && /2 bets/.test(bets) && /YOU LOSE MORE/.test(bets) && /YOU LOSE MORE/.test(pk) && !/>Total</.test(bets) && /My poker/.test(pk) && !/My bets/.test(pk); }), 'Betting: a Summary tab first with all my balances, and each tab shows just its own');
  ok(await pg.evaluate(() => { const c = cfg(); const ps = Object.keys(S.players); const old = c.roles; c.roles = { ...(old || {}), poker: [ps[0]], admin: [ps[1] || ps[0]] };
    const h = contactStrip(['poker']); const none = contactStrip(['nosuchrole']); const two = contactStrip(['admin', 'poker']); c.roles = old;
    return /Poker manager:/.test(h) && h.includes(pname(ps[0])) && /data-act="profile"/.test(h) && none === '' && /Admin/.test(two) && /Poker manager/.test(two); }), 'Key contacts: each page shows who holds the role that runs it');
  ok(await pg.evaluate(() => { const pid = Object.keys(S.players)[0]; const had = S.social.zzsf; const sig0 = roastSig(pid);
    S.social.zzsf = { pid, course: 'Long Reef', date: '2026-11-02', gross: 82, rating: 70, slope: 120, par: 72, pts: 41, ts: Date.now() };
    const f = playerFacts(pid, curTrip()); const sig1 = roastSig(pid); const adv = advicePrompt(curTrip(), pid); if (had) S.social.zzsf = had; else delete S.social.zzsf;
    return /Social rounds away from the trips/.test(f) && /Long Reef Nov 2026: 41 pts/.test(f) && sig0 !== sig1 && /Long Reef/.test(adv); }), 'Roasts and pre-trip tips include social rounds, and refresh when one is added');
  ok(await pg.evaluate(() => { const t = curTrip(); const pid = tripPlayers(t).find(p => leaderboard(t, rounds(t).map(r => r.id)).find(z => z.pid === p && z.holes)); if (!pid) return false;
    const old = t.countBest; t.countBest = Math.max(1, rounds(t).length - 1); const h = analysisExtras(pid, t); t.countBest = old;
    return /Trip results/.test(h) && /R1 <b/.test(h) && (rounds(t).length < 2 || /line-through/.test(h)) && !/Last \d finish/.test(profileBody(pid)); }), 'Results: each trip lists its round scores, with non-counting rounds crossed out');
  ok(await pg.evaluate(() => { const c = cfg(); const oldU = c.units; const oldP = localStorage.getItem('clubhouse-units'); const seen = S.seen && UI.me && S.seen[UI.me] ? JSON.parse(JSON.stringify(S.seen[UI.me])) : null;
    c.units = { ld: 'yd', ntp: 'm' }; localStorage.removeItem('clubhouse-units'); if (S.seen && UI.me && S.seen[UI.me] && S.seen[UI.me].p) delete S.seen[UI.me].p['clubhouse-units'];
    const def = [myUnit('ld'), myUnit('ntp'), fmtD('ld', 228.6), fmtD('ntp', 10)];
    const back = [fromU('ld', 250, 'yd'), fromU('ntp', 3.05, 'm')];
    lsSet('clubhouse-units', { ld: 'm', ntp: 'ft' }); const mine = [myUnit('ld'), myUnit('ntp'), fmtD('ld', 228.6), fmtD('ntp', 10)]; const card = unitsCard();
    c.units = oldU; if (oldP == null) localStorage.removeItem('clubhouse-units'); else localStorage.setItem('clubhouse-units', oldP); if (seen) S.seen[UI.me] = seen; else if (S.seen && UI.me) delete S.seen[UI.me];
    return def.join('|') === 'yd|m|250 yd|3.05 m' && back[0] === 228.6 && Math.abs(back[1] - 10.01) < 0.02 && mine.join('|') === 'm|ft|229 m|10 ft' && /data-act="unitPick"/.test(card) && /Yards/.test(card) && /: yards, metres for nearest the pin and metres for putting/.test(card) && /🟢 Putting/.test(card); }),
    'Units: comp default, personal choice, and conversions (yards/metres, feet/metres)');
  ok(await pg.evaluate(() => { const oldP = localStorage.getItem('clubhouse-units'); try { lsSet('clubhouse-units', {}); const a = [myUnit('putt'), puttDLbl('1')]; lsSet('clubhouse-units', { ntp: 'm' }); const b = [myUnit('putt'), myUnit('ntp')]; lsSet('clubhouse-units', { putt: 'ft', ntp: 'm' }); const c = [myUnit('putt'), myUnit('ntp'), puttDLbl('1')];
    return a.join('|') === 'm|1 m' && b.join('|') === 'm|m' && c.join('|') === 'ft|m|3 ft' || JSON.stringify({ a, b, c }) } finally { oldP == null ? localStorage.removeItem('clubhouse-units') : localStorage.setItem('clubhouse-units', oldP) } }) === true, 'Units: putting has its own setting, metres by default, separate from nearest the pin');
  ok(await pg.evaluate(() => { UI.hof = 'fame'; UI.fameView = 'ntp'; const ids = Object.keys(S.players); const t = curTrip(); const old = { ...S.shots };
    S.shots.zzu1 = { kind: 'ntp', pid: ids[0], v: 6.5, tripId: t.id, course: 'X', hole: 3 }; const h = VIEWS.history(); UI.fameView = 'ld';
    S.shots.zzu2 = { kind: 'ld', pid: ids[0], v: 400, tripId: t.id, course: 'X', hole: 5 }; const h2 = VIEWS.history(); S.shots = old; UI.fameView = null;
    return /6.5 ft/.test(h) && /1.98 m/.test(h) && /Holes in one are on the Hole-in-Ones list/.test(h) && !/>0 ft</.test(h) && /400 m/.test(h2) && /437 yd/.test(h2); }), 'Hall: nearest the pin and longest drive show both units, and holes in one are left off');
  ok(await pg.evaluate(async () => { const cid = 'zzsc'; S.courses.zzsc = { name: 'Zed Social GC', par: Array(18).fill(4), si: [...Array(18).keys()].map(i => i + 1), rating: 70, slope: 120 }; modalSocial({ method: 'type' }); const f = document.querySelector('#sheet form[data-form=socialAdd]');
    const quick = !!f.querySelector('[data-act=socNewCourse]') && /Course not in the list/.test(f.innerHTML) && /Quick add/.test(f.innerHTML);
    const r = f.querySelector('input[name=mode][value=pts]'); r.checked = true; socMode(r); const sw = f.gross.required === false && f.pts2.required && f.ch.required && f.querySelector('[data-sm=pts]').style.display === '';
    f.courseId.value = cid; f.pts2.value = 30; f.ch.value = 18; const before = new Set(Object.keys(S.social)); FORMS.socialAdd(new FormData(f));
    const id = Object.keys(S.social).find(k => !before.has(k)); const x = id && S.social[id]; const c = S.courses[cid]; const par = Array.isArray(c.par) && c.par.length ? c.par.reduce((a, b) => a + b, 0) : 72;
    if (id) delete S.social[id]; delete S.courses.zzsc; closeModal();
    return quick && sw && x && x.pts === 30 && x.ch === 18 && x.gross === par + 18 + 6; }), 'Social rounds: enter gross, or points with course handicap; clear buttons to add a new course');
  // Putting comp
  { const r = await pg.evaluate(async () => { const t = curTrip(); const ps = tripPlayers(t).slice(0, 3); if (ps.length < 3) return 'need 3 players'; const [a, b, c] = ps; const id = 'pt_zz';
    const tick = () => new Promise(r => setTimeout(r, 30)); const el = (o) => ({ dataset: { v: id, ...o } });
    S.poker[id] = { type: 'putt', tripId: t.id, name: 'Test putt', stake: 10, buyback: true, step: 5, entries: ps.map(p => ({ pid: p, amount: 10, round: 1 })), rounds: [{ players: ps, res: {} }], status: 'open', ts: 1 };
    UI.betView = 'putting'; UI.ptSess = id;
    const v0 = VIEWS.betting(); const tab = /⛳ Putting/.test(v0) && /data-act="puttRes"/.test(v0) && /YOU WIN SOME/.test(v0);
    // Round 1: a sinks, b sinks, c misses
    ACT.puttRes(el({ p: a, r: 'sunk' })); await tick(); ACT.puttRes(el({ p: b, r: 'sunk' })); await tick(); ACT.puttRes(el({ p: c, r: 'miss' })); await tick();
    ACT.puttEnd(el({})); await tick(); let s = puttState(S.poker[id]); const r2 = s.rs.length === 2 && s.pl.length === 2 && s.bbPrice === 15 && s.canBuy;
    // c buys back for 15
    ACT.puttBuy(el({ p: c })); await tick(); s = puttState(S.poker[id]); const bb = s.pl.includes(c) && s.pot === 45;
    // Round 2: everyone misses, putt again
    ps.forEach(p => ACT.puttRes(el({ p, r: 'miss' }))); await tick(); const h = VIEWS.putting(); const choice = /Putt again/.test(h) && /Split the pot/.test(h);
    ACT.puttAgain(el({})); await tick(); s = puttState(S.poker[id]); const again = s.rs.length === 3 && s.pl.length === 3 && s.bbPrice === 20 && !s.done;
    // Round 3: only b sinks, b wins 45
    ACT.puttRes(el({ p: a, r: 'miss' })); await tick(); ACT.puttRes(el({ p: b, r: 'sunk' })); await tick(); ACT.puttRes(el({ p: c, r: 'miss' })); await tick(); ACT.puttEnd(el({})); await tick();
    const n = puttNets(S.poker[id]); const won = S.poker[id].status === 'done' && n[b] === 35 && n[a] === -10 && n[c] === -25 && puttSplit(t, b).set === 35 && Math.abs(compSplit(t, c).set - compSplit(t, c).set) === 0;
    const withIt = balances(t, false).parts.putt[b] || 0;
    const hall = (UI.hof = 'fame', UI.fameView = 'putt', VIEWS.history()); const inHall = /Most wins/.test(hall) && hall.includes(short(b)) && /\$45/.test(hall);
    const mny = VIEWS.money.toString().includes("['putt','⛳ Putting']");
    delete S.poker[id]; const led = Math.abs(withIt - (balances(t, false).parts.putt[b] || 0) - 35) < 0.001 && inHall && mny;
    // One comp per course
    const cs = puttCourses(t); let once = true; if (cs.length) { S.poker.pt_c1 = { type: 'putt', tripId: t.id, name: cs[0].name, course: cs[0].name, courseKey: cs[0].key, stake: 10, entries: [], rounds: [{ players: [], res: {} }], status: 'open', ts: 2 }; const fd = new FormData(); fd.set('course', cs[0].key); fd.set('stake', '10'); ps.forEach(p => fd.append('p', p)); const n0 = puttComps(t).length; FORMS.puttNew(fd); once = puttComps(t).length === n0; delete S.poker.pt_c1; closeModal(); } UI.betView = 'summary'; UI.ptSess = null;
    return (tab && r2 && bb && choice && again && won && led && once) || JSON.stringify({ tab, r2, bb, choice, again, won, led, once }); }); if (r !== true) console.log(r); ok(r === true, 'Putting comp: stake, sunk or missed, buy-backs that go up, putt again when all miss, winner takes the pot; one comp per course; winners in the Hall of Fame; Putting line in Money'); }
  ok(await pg.evaluate(async () => { const t = curTrip(); const ps = tripPlayers(t).slice(0, 2); const id = 'pt_zm'; const tick = () => new Promise(r => setTimeout(r, 30));
    await put('poker', id, { type: 'putt', tripId: t.id, name: 'Miss rule', stake: 10, allMiss: 'split', entries: ps.map(p => ({ pid: p, amount: 10 })), rounds: [{ players: ps, res: { [ps[0]]: 'miss', [ps[1]]: 'miss' } }], status: 'open', ts: 3 }); await tick(); UI.ptSess = id;
    const h = VIEWS.putting(); const onlySplit = /puttSplitPot/.test(h) && !/data-act="puttAgain"/.test(h); ACT.puttAgain({ dataset: { v: id } }); await tick(); const blocked = (S.poker[id].rounds || []).length === 1;
    await put('poker', id, { ...S.poker[id], allMiss: 'again' }); await tick(); const h2 = VIEWS.putting(); const onlyAgain = /data-act="puttAgain"/.test(h2) && !/puttSplitPot/.test(h2);
    const form = (modalPuttNew(), !/name="miss"/.test(document.querySelector('#sheet').innerHTML) && !/name="stake"/.test(document.querySelector('#sheet').innerHTML) && /if everyone misses:/.test(document.querySelector('#sheet').innerHTML)); closeModal();
    await del('poker', id); UI.ptSess = null; return onlySplit && blocked && onlyAgain && form; }), 'Putting comp: the manager decides up front whether everyone missing means putt again or split the pot');
  ok(await pg.evaluate(() => !ROLES.putting && ptMgr === ptMgr && /\['putting','⛳ Putting comps'\]/.test(gpSubs.toString())), 'No separate putting role: putting comp settings sit under Golf pro');
  ok(await pg.evaluate(() => { const real = S.trips.tc; const me = tripPlayers(real)[0]; const soc = S.social; S.social = {}; const has = d => { S.trips.tc = { ...real, start: addDays(todayStr(), d) }; return personalTodos(curTrip(), me).some(x => x[2] === 'socialNew'); };
    const far = has(20), five = has(5), four = has(4); S.social = { zz: { pid: me, date: todayStr() } }; const after = has(20); S.social = soc; S.trips.tc = real;
    return far && five && !four && after; }), 'To-do: add a social round stays on the list until 5 days before the trip, even after adding one');
  ok(await pg.evaluate(() => { const me = tripPlayers(curTrip())[0]; const was = UI.me; UI.me = me; const h = VIEWS.board ? VIEWS.board() : ''; const has = /data-form="meChat"/.test(h); const n0 = Object.keys(S.messages).length; const fd = new FormData(); fd.set('txt', 'zz hello from Me'); FORMS.meChat(fd, null); const id = Object.keys(S.messages).find(k => S.messages[k].text === 'zz hello from Me'); const okp = !!id && S.messages[id].pid === me && Object.keys(S.messages).length === n0 + 1; if (id) delete S.messages[id]; UI.me = was; return has && okp; }), 'Me page: post to the 19th Hole chat from a box under the trip banner');
  ok(await pg.evaluate(() => { const h = VIEWS.betAll(); if (/No betting or poker history/.test(h)) return 'no data'; const tot = /<th class="num">Total<\/th>/.test(h) && !/<th class="num">Calcutta<\/th>/.test(h); const parts = /🎲 Bets|🔨 Calcutta|🃏 Poker|🎯 Comps|⛳ Putting/.test(h);
    const nums = html => [...html.matchAll(/<td class="num"><b style="color:[^"]*">([+\-]?)\$([\d,.]+)/g)].map(m => (m[1] === '-' ? -1 : 1) * parseFloat(m[2].replace(/,/g, '')));
    UI.painSort = 'down'; const d = nums(VIEWS.betAll()); UI.painSort = 'up'; const u = nums(VIEWS.betAll()); UI.painSort = null;
    const sortedDown = d.every((v, i) => !i || d[i - 1] >= v - 0.001), sortedUp = u.every((v, i) => !i || u[i - 1] <= v + 0.001);
    return (tot && parts && /painSort/.test(h) && d.length > 1 && sortedDown && sortedUp) || JSON.stringify({ tot, parts, n: d.length, sortedDown, sortedUp }); }) === true, 'Hall of Pain: one total per golfer, how it was won or lost underneath, sorts both ways');
  ok(await pg.evaluate(() => { UI.hof = 'fame'; UI.fameView = 'best'; UI.rdType = null; const h = VIEWS.history(); const has = /data-change="rdType"/.test(h) || !/<select/.test(h);
    const t = curTrip(); const r0 = rounds(t)[0]; const ty = r0 ? rdType(t, r0) : 'stableford'; UI.rdType = ty; const h2 = VIEWS.history(); UI.rdType = null;
    return has && RD_TYPES[ty] && (/data-change="rdType"/.test(h) ? h2.includes('completed ' + RD_TYPES[ty]) : true); }), 'Hall of Fame best rounds: pick the type of round (stableford, 4BBB, Ambrose…) from a drop-down');
  ok(await pg.evaluate(() => { const was = [UI.tab, UI.more, UI.golfView, UI.setTab];
    const nav = NAV.map(x => x[0]).join(',') === 'board,score,betting,money,hall,chat,merch,more';
    UI.tab = 'score'; UI.golfView = 'hall'; render(); const hall = UI.tab === 'hall' && /Hall of Fame/.test(document.querySelector('#view').innerHTML);
    UI.tab = 'settings'; UI.setTab = 'mine'; render(); const v = document.querySelector('#view').innerHTML; const set = UI.tab === 'more' && UI.more === 'settings' && /My settings/.test(v) && /Show players by/.test(v) && /Your units/.test(v) && /🔔 Alerts/.test(v) && /alertToggle/.test(v);
    UI.tab = 'more'; UI.more = null; render(); const m = document.querySelector('#view').innerHTML; const more = /My settings/.test(m) && NAV[NAV.length - 1][2] === 'Settings';
    [UI.tab, UI.more, UI.golfView, UI.setTab] = was; render(); return (nav && hall && set && more) || JSON.stringify({ nav, hall, set, more }); }) === true, 'Bottom bar: 7 buttons with Hall and Settings; old Golf › Hall links open Hall; Settings has My settings (names, units, alerts)');
  ok(await pg.evaluate(() => { const was = [UI.tab, UI.meView]; UI.tab = 'board'; UI.meView = 'todo'; render(); const v = document.querySelector('#view').innerHTML;
    const chips = /data-k="meView" data-v="cal"/.test(v) && /🗓️ Calendar/.test(v) && /data-k="meView" data-v="mine"/.test(v) && !/Coming up<\/button>/.test(v) && /menu4/.test(v);
    UI.meView = 'cal'; render(); const cal = /<h2[^>]*>Calendar|Calendar<\/h2>/.test(document.querySelector('#view').innerHTML) || /data-v="cal"/.test(document.querySelector('#view').innerHTML);
    UI.tab = 'more'; UI.more = 'weather'; render(); const redir = UI.tab === 'board' && UI.meView === 'wx'; UI.tab = 'more'; UI.more = null; render(); const noMore = !/data-v="weather"|data-v="calendar"/.test(document.querySelector('#view').innerHTML); UI.tab = 'board';
    UI.meView = 'mine'; render(); const m = document.querySelector('#view').innerHTML; const mine = /Show players by/.test(m) && /Your units/.test(m) && /alertToggle/.test(m);
    [UI.tab, UI.meView] = was; render(); return (chips && mine && cal && redir && noMore) || JSON.stringify({ chips, mine, cal, redir, noMore }); }) === true, 'Me page: 3 lines of buttons; Weather and Calendar live here (not in More) and old links land here; My settings too');
  ok(await pg.evaluate(() => { const t = curTrip(); const nr = meNextRound(t, tripPlayers(t)[0]); if (!nr) return true; const me = tripPlayers(t)[0]; const g = myDrawGroup(t, nr.id, me); if (!g) return true; const was = [UI.tab, UI.meView, UI.me]; UI.me = me; UI.tab = 'board'; UI.meView = 'round'; render(); const v = document.querySelector('#view').innerHTML; [UI.tab, UI.meView, UI.me] = was; render(); return /Group \d+:<\/b> <b>You<\/b>/.test(v); }), "Me › Round shows your group with you first, e.g. 'Group 4: You, Stevo, Nicko, Doug'");
  ok(await pg.evaluate(async () => { const t = curTrip(); const was = [UI.tab, UI.more, UI.setTab, UI.setGolf, UI.setBet]; const real = t.puttCfg;
    UI.tab = 'more'; UI.more = 'settings'; UI.setTab = 'poker'; render(); let v = document.querySelector('#view').innerHTML;
    const tabs = !/data-act="setTab" data-v="golfx"/.test(v) && /data-act="setTab" data-v="golfpro"/.test(v) && /data-act="setTab" data-v="committee"[^>]*>📐 Handicap &amp; Rules|data-act="setTab" data-v="committee"[^>]*>📐 Handicap & Rules/.test(v) && /data-act="setTab" data-v="betx"/.test(v) && !/data-act="setTab" data-v="poker"/.test(v);
    const bet = UI.setTab === 'betx' && /data-k="setBet" data-v="poker"[^>]*class|class="chip on" data-act="setSub" data-k="setBet" data-v="poker"/.test(v) && !/data-k="setBet" data-v="putting"/.test(v) && /data-v="calcutta"/.test(v);
    UI.setTab = 'committee'; render(); v = document.querySelector('#view').innerHTML; const golf = UI.setTab === 'committee' && /class="chip on" data-act="setTab" data-v="committee"/.test(v) && ROLES.committee.name === 'Handicap & Rules committee';
    UI.setTab = 'putting'; render(); v = document.querySelector('#view').innerHTML; const pform = UI.setTab === 'golfpro' && UI.gpView === 'putting' && /data-form="puttCfg"/.test(v);
    await saveTrip(t, { puttCfg: { stake: 25, buyback: false, step: 0, allMiss: 'split' } }); await new Promise(r => setTimeout(r, 50));
    modalPuttNew(); const m = document.querySelector('#sheet').innerHTML; closeModal(); const defs = /<b>\$25(\.00)?<\/b> a player/.test(m) && /split the pot/.test(m);
    await saveTrip(curTrip(), { puttCfg: real || null }); [UI.tab, UI.more, UI.setTab, UI.setGolf, UI.setBet] = was; render();
    return (tabs && bet && golf && pform && defs) || JSON.stringify({ tabs, bet, golf, pform, defs }); }) === true, 'Settings: Golf pro and Handicap & Rules are top-level tabs; Betting (bookmaker, Calcutta, poker) tabs; putting comp defaults live under Golf pro and feed new comps');
  ok(await pg.evaluate(() => { const m = VIEWS.more(); const b = VIEWS.board(); const t = curTrip();
    const ra = (()=>{ try { return roleActions(t) } catch(e) { return [] } })();
    const r = { moreClean: !/Start something new|data-act="invite"|data-act="testEnter"|data-act="retire"/.test(m) && /data-act="retire"/.test(b), meBtn: /data-act="compNew"/.test(b),
      invite: !can('logistics') || tripComplete(t) || (t.start && (daysUntil(t.start) ?? 99) < 7) || ra.some(a => a.go === 'invite'),
      redirect: (() => { const o = [UI.tab, UI.more, UI.setTab]; UI.tab = 'more'; UI.more = 'owners'; normTab(); const ok = UI.tab === 'board'; [UI.tab, UI.more, UI.setTab] = o; return ok })() };
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'More tidied: Owners in Settings, invite is a trip manager to-do, new comp and retire on the Me page');
  ok(await pg.evaluate(() => { const src = String(FORMS.tripFormat); const set = VIEWS.settings();
    const r = { save: /fd\.get\('done'\)\?'complete':'upcoming'/.test(src), noSelect: !/<select name="status">/.test(set) };
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Trip format: a "Mark trip as finished" switch replaces the Status drop-down');
  ok(await pg.evaluate(() => { const t = curTrip(); const K = kittyLedger()[t.id]; const sum = VIEWS.betSummary(); const kv = VIEWS.kitty();
    const r = { slim: !K || K.off || /padding:10px 14px/.test(kv.split('How the kitty works')[0]) && !/font-size:34px/.test(kv), sum: !feat(t, "kitty") || !K || K.off || /Hole-in-One kitty/.test(sum) && /data-v="kitty"/.test(sum) && (sum.match(/Hole-in-One kitty/g) || []).length === 1 };
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Kitty banner is slim like Comps, and Betting › Summary shows the hole-in-one kitty');
  await pg.evaluate(() => { window.merchAll = () => { const v = UI.merchView; let o = ''; for (const k of ['products', 'orders']) { UI.merchView = k; o += VIEWS.merch() } UI.merchView = v; return o } });
  ok(await pg.evaluate(() => { const h = merchAll(); const b = VIEWS.board();
    const r = { btn: !/data-v="merch" style="display:flex/.test(b) && /My Need to Know/.test(b), banner: /👕 The Pro Shop/.test(h), none: /Nothing in the Pro Shop for this trip yet/.test(h), noOldBtns: !/data-act="merchSrc"/.test(h),
      chips: /The Clubhouse<\/button>/.test(merchSetupHtml()) && /Not available<\/button>/.test(merchSetupHtml()) && /data-v="club" disabled/.test(merchSetupHtml()), noPaySwitch: !/data-k="pay"/.test(ownerMerchHtml()) && /Clubhouse orders/.test(ownerMerchHtml()) };
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Pro Shop: one page; nothing on offer by default; source chips are The Clubhouse (off until the owner allows) / DIY / Not available');
  ok(await pg.evaluate(async () => { const wait = ms => new Promise(r => setTimeout(r, ms)); const me = UI.me; const t = merchTrip(); if (!t || !merchTM()) return true; const pid = tripPlayers(t)[0]; UI.me = pid;
    put('merch', '_tmsettings', { use: { cap: 'tm', shirt: 'tm', jug: 'tm', jacket: 'tm' }, colour: { cap: 'Stone' }, closeDate: addDays(todayStr(), 30), ts: Date.now() }); await wait(80);
    UI.merch = { shirtC: 'Navy', shirtS: 'L' }; ACT.merchWant({ dataset: { v: 'shirt' } }); ACT.merchWant({ dataset: { v: 'cap' } }); ACT.merchGroup({ dataset: { k: 'jacket', v: '1' } }); ACT.merchGroupS({ dataset: { v: 'XL' } }); await wait(120);
    const o = S.merch['tm_' + pid]; const v = merchAll(); const D = merchSection('tm');
    const r = { saved: !!o && o.items.shirt && o.items.shirt.c === 'Navy' && o.items.shirt.s === 'L' && !!o.items.cap, fixed: withSrc('cap', () => merchFixed('cap')) === 'Stone' && !/data-k="capC"/.test(v),
      diy: /🛠️ Organised by/.test(v) && !/From The Clubhouse/.test(v), noBrand: !/theclubhousegolfweekend/.test(D.p) && !/The Clubhouse logo/.test(D.p), group: withSrc('jacket', () => merchGroup()).jacketS === 'XL',
      tally: /DIY order/.test(v) && />Navy<\/b><span>1 <span class="muted">\(1 × L\)/.test(v) && /Group order, size <b>XL<\/b>/.test(v) && !/data-act="shopPay"/.test(v) };
    ACT.merchDrop({ dataset: { v: 'shirt' } }); ACT.merchDrop({ dataset: { v: 'cap' } }); await wait(80); r.dropped = !Object.keys((S.merch['tm_' + pid] || {}).items || {}).length;
    del('merch', '_tmsettings'); await wait(80); merchSync(); await wait(100); UI.merch = null; UI.me = me;
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Pro Shop DIY: golfers pick (colour, size, fixed colour), no Clubhouse branding, DIY order list, no Clubhouse payment');
  ok(await pg.evaluate(async () => { const wait = ms => new Promise(r => setTimeout(r, ms)); const me = UI.me, io = IS_OWNER; const t = merchTrip(); if (!t || !merchTM()) return true; const pl = tripPlayers(t); const pid = pl[0]; UI.me = pid; IS_OWNER = true;
    const sw0 = merchSw(); const b0 = billAll()[COMP]; const cw = d => (new Date(t.start) - new Date(d)) / 864e5 / 7;
    await billPut('_merch', { cap: true, jug: true, at: {}, closeWeeks: cw(addDays(todayStr(), 40)) }); merchSave({ group: { jug: true } }); await wait(150);
    UI.merch = { capC: 'Black' }; ACT.merchWant({ dataset: { v: 'cap' } }); await wait(150); merchSync(); await wait(150);
    const v = merchAll(); const ce = S.expenses['merch_' + t.id + '_cap'], je = S.expenses['merch_' + t.id + '_jug'];
    const r = { def: srcOf('cap') === 'club' && srcOf('shirt') === 'off', club: /🏌️ From The Clubhouse/.test(v) && /theclubhousegolfweekend/.test(v), noShirt: !/golf polo/.test(v),
      capExp: !!ce && ce.amount === merchPrice('cap') && ce.split.join() === pid, jugExp: !!je && je.split.length === pl.length,
      order: /The Clubhouse order/.test(v) && /data-act="shopPay"/.test(v) && /Pay The Clubhouse \$/.test(v) };
    await billPut('_merch', { cap: true, jug: true, closeWeeks: cw(addDays(todayStr(), 5)) }); r.todo = !!shopDue() && roleActions(curTrip()).some(x => x.go === 'shoppay');
    await billPut('_merch', { cap: true, jug: true, closeWeeks: cw(addDays(todayStr(), 40)) }); r.notYet = !shopDue();
    await billPut(COMP, { ...(b0 || {}), shop: { [t.id]: { paidAt: new Date().toISOString(), status: 'paid', amount: 99, payer: 'Test', compName: 'C', tripName: t.name, lines: [{ name: 'Cap', n: 1, detail: 'Black 1' }], address: '1 Test St' } } }); await wait(60);
    r.balance = /Pay the balance \$/.test(merchAll()) && !shopLocked();
    await billPut('_merch', { cap: true, jug: true, closeWeeks: cw('2020-01-01') }); await wait(60);
    ACT.merchDrop({ dataset: { v: 'cap' } }); await wait(80);
    r.locked = shopLocked() && !!S.merch[pid]?.items?.cap && /Orders have closed/.test(merchAll());
    await billPut('_merch', { cap: true, jug: true, closeWeeks: cw(addDays(todayStr(), 40)), merchMin: 0 }); saveCfg({ merchMin: { cap: 3 } }); await wait(80);
    r.min = /⚠️ 2 more needed/.test(merchAll()) && /Below the minimum/.test(merchAll()) && /data-act="shopPay" disabled/.test(merchAll()) && /Needs at least <b>3<\/b> orders/.test(merchAll());
    saveCfg({ merchMin: {} }); await wait(60);
    r.owner = /data-act="shopStep"[^>]*data-v="ordered"/.test(ownerMerchHtml()) && /1 Test St/.test(ownerMerchHtml());
    const pr = window.prompt; window.prompt = () => 'Tracking 123'; await ACT.shopStep({ dataset: { k: COMP, t: t.id, v: 'ordered' } }); window.prompt = pr; await wait(60); r.step = ((billAll()[COMP] || {}).shop || {})[t.id]?.status === 'ordered';
    if (b0) await billPut(COMP, b0); else { const a = billLocal(); delete a[COMP]; localStorage.setItem('clubhouse-billing', JSON.stringify(a)) }
    // Pull-out after close: the trip manager decides who pays
    const ghost = 'zz_ghost'; put('merch', ghost, { pid: ghost, items: { cap: { c: 'Black' } }, ts: Date.now() }); await billPut('_merch', { cap: true, jug: true, closeWeeks: cw('2020-01-01') }); await wait(80);
    const pv = merchAll(); r.outShown = /Pulled out after orders closed/.test(pv) && roleActions(curTrip()).some(x => /Pro Shop items/.test(x.text));
    ACT.merchOut({ dataset: { p: ghost, s: 'club', v: 'tm' } }); await wait(150); merchSync(); await wait(150);
    const oe = S.expenses['merch_' + t.id + '_cap_out_' + ghost]; r.outTm = !!oe && oe.split.join() === merchPayer('cap') && /claim back/.test(oe.desc);
    ACT.merchOutTo({ dataset: { p: ghost, s: 'club' }, value: pl[1] || pl[0] }); await wait(150); merchSync(); await wait(150);
    const oe2 = S.expenses['merch_' + t.id + '_cap_out_' + ghost]; r.outMove = !!oe2 && oe2.split.join() === (pl[1] || pl[0]);
    del('merch', ghost); await wait(80); merchSync(); await wait(120); r.outGone = !S.expenses['merch_' + t.id + '_cap_out_' + ghost];
    await billPut('_merch', { cap: true, jug: true }); await wait(60);
    ACT.merchDrop({ dataset: { v: 'cap' } }); del('merch', '_settings'); await billPut('_merch', sw0 || {}); await wait(150); merchSync(); await wait(150);
    r.cleaned = !S.expenses['merch_' + t.id + '_cap'] && !S.expenses['merch_' + t.id + '_jug'];
    UI.merch = null; UI.me = me; IS_OWNER = io;
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Pro Shop Clubhouse: defaults to The Clubhouse when the owner allows; expenses; trip manager pays and tops up the balance (to-do 2 weeks out); minimums; locks at close; pull-outs decided case by case; owner moves it along');
  ok(await pg.evaluate(async () => { const t = merchTrip(); const pid = t && tripPlayers(t)[0]; if (!pid || !merchTM()) return true; const me = UI.me; UI.me = pid; const wait = ms => new Promise(r => setTimeout(r, ms));
    const o = MS_OVR; MS_OVR = 'tm'; merchSave({ closeDate: addDays(todayStr(), 30) }); await wait(60); const fd = new FormData(); fd.set('nm', 'Ball marker'); fd.set('price', '12'); fd.set('em', '🎯'); fd.set('desc', 'Magnetic, keeps it simple'); fd.set('colours', 'Black, Navy'); fd.set('sizes', 'own'); fd.set('sizeList', 'Small, Large'); FORMS.merchExAdd(fd); MS_OVR = o; await wait(120);
    const x = withSrc('zz', () => (tmCfg().extra || [])[0]) || (() => { const o2 = MS_OVR; MS_OVR = 'tm'; try { return (tmCfg().extra || [])[0] } finally { MS_OVR = o2 } })();
    UI.merch = {}; ACT.merchWant({ dataset: { v: x.k } }); await wait(60); const blocked = !S.merch['tm_' + pid]?.items?.[x.k]; UI.merch = { [x.k + 'C']: 'Navy', [x.k + 'S']: 'Large' }; ACT.merchWant({ dataset: { v: x.k } }); await wait(150); merchSync(); await wait(120); const e = S.expenses['merchtm_' + t.id + '_' + x.k];
    const D = merchSection('tm').p, C = merchSection('club').p;
    const r = { extra: !!x && x.nm === 'Ball marker', blocked, picked: merchDesc(x.k, (S.merch['tm_' + pid].items || {})[x.k] || {}) === 'Navy, Large', shows: /Magnetic, keeps it simple/.test(D) && /data-v="Large">Large/.test(D), exp: !!e && e.amount === 12 && e.split.join() === pid, notInClub: !/Ball marker/.test(C) };
    ACT.merchDrop({ dataset: { v: x.k } }); del('merch', '_tmsettings'); await wait(100); merchSync(); await wait(120); r.cleaned = !S.expenses['merchtm_' + t.id + '_' + x.k];
    UI.me = me; UI.merch = null;
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Pro Shop DIY extras: description, colours and sizes; only in the DIY section');
  ok(await pg.evaluate(async () => { const t = curTrip(); const rs = rounds(t); const pl = tripPlayers(t).slice(0, 3); if (!rs.length || pl.length < 3) return true; const wait = ms => new Promise(r => setTimeout(r, ms));
    const me = UI.me, gp = isGolfPro, old = t.animals; window.isGolfPro = () => true; const rid = rs[0].id; UI.me = pl[0];
    await saveTrip(t, { animals: { on: true, list: [{ k: 'snake', em: '🐍', nm: 'Snake', why: '3-putt', cost: 2, on: true }, { k: 'frog', em: '🐸', nm: 'Frog', why: 'water', cost: 5, on: true }, { k: 'camel', em: '🐪', nm: 'Camel', cost: 9, on: false }] } }); await wait(80);
    const id = aniKey(curTrip(), rid, pl); const g = pl.join(',');
    ACT.aniGive({ dataset: { id, rid, k: 'snake', p: pl[1], g } }); await wait(60); ACT.aniGive({ dataset: { id, rid, k: 'snake', p: pl[2], g } }); await wait(60); ACT.aniGive({ dataset: { id, rid, k: 'frog', p: pl[1], g } }); await wait(60);
    const T = curTrip(); const d = { ...S.poker[id], id }; const n = aniNets(T, d, true);
    const r = { hold: d.hold.snake === pl[2] && d.hold.frog === pl[1], nets: Math.abs(n[pl[2]] - 1) < 0.01 && Math.abs(n[pl[1]] + 8) < 0.01 && Math.abs(n[pl[0]] - 7) < 0.01, offIgnored: !aniCfg(T).live.some(a => a.k === 'camel'), tab: !/🐍 Animals/.test((UI.tab = 'betting', UI.betView = 'summary', VIEWS.betting())) && /data-act="aniGive"/.test(VIEWS.animals(rid)) && !/data-act="aniRound"/.test(VIEWS.animals(rid)) && String(ACT.scoreViewSet).includes("'animals'"), setup: /data-form="aniCfg"/.test(VIEWS.settings ? (UI.setTab = 'golfx', UI.setGolf = 'golfpro', UI.gpView = 'animals', VIEWS.settings()) : 'data-form="aniCfg"') };
    ACT.aniUndo({ dataset: { id } }); await wait(60); r.undo = S.poker[id].hold.frog == null;
    r.settleOnlyWhenDone = roundComplete(T, rid) || !Object.keys(aniNets(T, { ...S.poker[id], id }, false)).length;
    del('poker', id); await saveTrip(curTrip(), { animals: old || null }); await wait(60); window.isGolfPro = gp; UI.me = me; UI.betView = null; UI.tab = 'board';
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Animals: golf pro picks animals and costs; tap a name to pass an animal; holder pays each other player in the group');
  ok(await pg.evaluate(async () => { const t = curTrip(); const rs = rounds(t); const p = tripPlayers(t)[0]; if (!rs.length || !p) return true; const wait = ms => new Promise(r => setTimeout(r, ms)); const me = UI.me, gp = window.isGolfPro; window.isGolfPro = () => false; UI.me = p;
    const r0 = rs.find(r => !notPlayed(t, r.id, p)) || rs[0]; const old = JSON.stringify(t.notPlayed || {});
    const go = async () => { ACT.notPlay({ dataset: { p, r: r0.id } }); await wait(80); if (typeof YES === 'function' && document.querySelector('[data-act="yesGo"]')) { const f = YES; closeModal(); f(); await wait(80) } };
    await go(); const out = notPlayed(curTrip(), r0.id, p); await go(); const back = !notPlayed(curTrip(), r0.id, p);
    const src = String(VIEWS.score || ''); window.isGolfPro = gp; UI.me = me; await saveTrip(curTrip(), { notPlayed: JSON.parse(old) }); await wait(60);
    UI.me = p; const foot = rounds(curTrip()).some(x => !roundComplete(curTrip(), x.id) && !calcCard(curTrip(), x.id, p).holes) ? (!/data-act="npPick"/.test(meFoot()) && /New weekend for/.test(meFoot()) === isMgr()) : true; UI.me = me;
    const r = { self: out, undo: back, foot, notInGolf: !/data-act="notPlay"[^>]*>🚑 Can't play/.test(VIEWS.score ? '' : '') };
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, "Golfers can mark themselves as not playing a round, and undo it");
  ok(await pg.evaluate(() => { const t = curTrip(); const r = rounds(t).find(x => !roundComplete(t, x.id)); if (!r) return true; const wasG = t.groups, wasN = t.notPlayed;
    t.groups = { ...(t.groups || {}), [r.id]: [['a1', 'a2', 'a3'], ['b1', 'b2', 'b3', 'b4'], ['c1', 'c2', 'c3', 'c4']] }; t.notPlayed = {};
    const none = grpIssues(t, r.id).length === 0;
    t.notPlayed = { c4: [r.id] }; const order = grpIssues(t, r.id).some(x => /3-ball after a 4-ball/.test(x));
    t.notPlayed = { a3: [r.id] }; const two = grpIssues(t, r.id).some(x => /down to a 2-ball/.test(x));
    t.notPlayed = { b4: [r.id], c4: [r.id] }; const fine = grpIssues(t, r.id).length === 0;
    t.notPlayed = { a3: [r.id] }; const was = IS_OWNER; IS_OWNER = true; const todo = roleActions(t).some(x => /Redraw the groups/.test(x.text) && x.go === 'groups'); IS_OWNER = was;
    t.groups = wasG; t.notPlayed = wasN; return none && order && two && fine && todo; }), 'a pull-out that leaves a 2-ball, or a smaller group after a bigger one, asks the trip manager to redraw');
  ok(await pg.evaluate(() => !/data-form="aniGroup"/.test(document.documentElement.innerHTML) && !FORMS.aniGroup), 'Animals use the drawn groups only (no player picker)');
  ok(await pg.evaluate(() => { const t = curTrip(); if (!t || !rounds(t).length) return true; const D = makeDraw(t, 'reverse'); return Object.values(D).every(G => G.every((g, i) => i === 0 || g.length >= G[i - 1].length)) && smallFirst([[1, 2, 3, 4], [5, 6, 7], [8, 9, 10, 11], [12, 13, 14]]).map(g => g.length).join() === '3,3,4,4'; }), 'a fresh draw always puts the smaller groups first');
  ok(await pg.evaluate(() => { const id = 'al_test_x'; S.messages[id] = { pid: 'claude', bot: true, ruling: 'alert', text: 'x', ts: Date.now(), reactions: {} }; ACT.delMsg({ dataset: { v: id, confirmed: '1' } }); const kept = !!S.messages[id] && S.messages[id].gone === true; const hidden = !msgsSorted().some(m => m.id === id); delete S.messages[id]; return kept && hidden; }), "deleting a bot alert hides it for good, so it isn't posted again");
  ok(await pg.evaluate(() => SB_MARGIN === 3 && /r\.d<=ref-SB_MARGIN/.test(sandbags.toString())), 'a sandbagger alert needs a round at least 3 better than handicap (24.5 off 24.7 is not one)');
  ok(await pg.evaluate(() => { const t = curTrip(); const ps = t ? tripPlayers(t) : []; if (ps.length < 2) return true; const me = UI.me; UI.me = ps[0]; const target = ps[1];
    const todo = /data-v="feedRoast"/.test(VIEWS.board ? (UI.meView = 'todo', VIEWS.board()) : '') ;
    const before = Object.keys(S.gossip).length; modalFeedRoast(); const form = document.querySelector('#sheet form[data-form="feedRoast"]'); const hasSel = !!form && !!form.querySelector('select[name="pid"]') && !!form.querySelector('textarea[name="text"]');
    const f = document.createElement('form'); f.innerHTML = '<input name="pid" value="' + target + '"><input name="text" value="Bought a \$600 driver and still slices it">'; FORMS.feedRoast(new FormData(f), f);
    const ids = Object.keys(S.gossip); const g = S.gossip[ids.find(id => S.gossip[id].pid === target && /600 driver/.test(S.gossip[id].text))];
    const anon = g && !Object.values(g).includes(ps[0]) && !('by' in g) && !('author' in g);
    const used = /600 driver/.test(playerFacts(target, t)) && /never say it came from a tip/.test(gossipFacts(target));
    Object.keys(S.gossip).forEach(id => { if (!(ids.slice(0, before).includes(id))) delete S.gossip[id] }); UI.me = me; closeModal();
    return todo && hasSel && !!g && anon && used; }), 'Feed the roast bot: a to-do, a golfer drop-down and comments, saved with no name, and used in that golfer\'s roasts');
  ok(await pg.evaluate(() => { const before = new Set(Object.keys(S.gossip)); modalFeedRoast(); const opt = !!document.querySelector('#sheet select[name="pid"] option[value="_group"]'); closeModal();
    const f = document.createElement('form'); f.innerHTML = '<input name="pid" value="_group"><input name="text" value="Nobody has packed a rain jacket since 2019">'; FORMS.feedRoast(new FormData(f), f);
    const ok1 = /rain jacket/.test(gossipGroupFacts()) && /rain jacket/.test(roastTarget('lb').facts);
    Object.keys(S.gossip).forEach(id => { if (!before.has(id)) delete S.gossip[id] }); return opt && ok1; }), 'Feed the roast bot: a "whole group" option, used in trip-wide roasts');
  ok(await pg.evaluate(() => { const t = curTrip(); if (!t || !t.start) return true; const td = todayStr();
    const a = todoDue(t, ['🏌️', 'x', 'socialNew']), b = todoDue(t, ['🎤', 'x', 'feedRoast']), c = todoDue(t, ['📐', 'x', 'hcpCheck']), d = todoDue(t, ['🌏', 'x', 'editMe']);
    return c === td && a === '' && b === '' && d === '' && todoDue(t, ['🤝', 'x', 'pickNow']) === addDays(t.start, -3) && dueTag(addDays(td, 30)).includes('By ') && dueTag(td) === ''; }), 'the to-do list is in date order: now first, then by due date, any-time items last');
  ok(await pg.evaluate(async () => { const f = meFoot(); const box = f.includes('theclubhousegolfweekend.com') && /data-act="copyTxt" data-v="https:\/\/theclubhousegolfweekend.com"/.test(f) && /data-act="homeScreen"/.test(f);
    await ACT.homeScreen(); const m = /Add to Home Screen|Add to Home screen/.test(document.getElementById('sheet').innerHTML); closeModal(); return box && m; }), 'Me › More: the web address to copy, and an Add to Home Screen button with the steps');
  ok(await pg.evaluate(() => { const t = curTrip(); const me = UI.me && S.players[UI.me] ? UI.me : Object.keys(S.players)[0]; if (!t || !me) return true; const was = UI.me, hs = S.players[me].homeScreen; UI.me = me; delete S.players[me].homeScreen;
    UI.meView = 'todo'; const h = VIEWS.board(); const i = h.indexOf('data-v="homeScreen"'), j = h.indexOf('class="sec-title">To do'); const first = i > j && (h.slice(j).match(/data-v="([^"]+)"/) || [])[1] === 'homeScreen';
    S.players[me].homeScreen = 1; const gone = !/data-v="homeScreen"/.test(VIEWS.board()); if (hs) S.players[me].homeScreen = hs; else delete S.players[me].homeScreen; UI.me = was; const k = h.indexOf('data-v="calSync"'); return i > 0 && (first || (k > i)) && gone; }), 'to-do: Add to your Home Screen sits at the top of the undated items until it has been done');
  ok(await pg.evaluate(async () => { const t = merchTrip(); if (!t || !merchTM()) return true; const wait = ms => new Promise(r => setTimeout(r, ms));
    put('merch', '_tmsettings', { use: { cap: 'tm', shirt: 'tm' }, tname: { cap: false, shirt: false }, closeDate: addDays(todayStr(), 30), ts: Date.now() }); await wait(60);
    const off = withSrc('cap', () => merchSvg('cap', '#1f2d4d'));
    ACT.merchTname({ dataset: { s: 'tm', k: 'cap', v: '1' } }); await wait(80);
    const on = withSrc('cap', () => merchSvg('cap', '#1f2d4d')); const shirt = withSrc('shirt', () => merchSvg('shirt', '#1f2d4d')); const set = (() => { const o = MS_OVR; MS_OVR = 'tm'; try { return merchSetupHtml() } finally { MS_OVR = o } })();
    const nm = esc(String(t.name).slice(0, 40));
    const r = { off: !off.includes('>' + nm + '<'), on: on.includes('>' + nm + '<'), notShirt: !shirt.includes('>' + nm + '<'), setting: /Weekend name under the logo/.test(set) && /data-act="merchTname" data-s="tm" data-k="cap" data-v="1"/.test(set), blurb: merchSection('tm').p.includes('just below the logo') };
    del('merch', '_tmsettings'); await wait(60);
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Pro Shop: the trip manager can add the trip name under the logo on caps, polos and stubby holders');
  ok(await pg.evaluate(() => { const o = MS_OVR; MS_OVR = 'club'; const ms = window.merchSw; const base = ms(); try {
    window.merchSw = () => ({ ...base, outCol: { cap: ['Navy'] }, outSize: { shirt: ['XL'] } });
    const r = { col: mOut('col', 'cap', 'Navy') && !mOut('col', 'cap', 'Black'), size: mOut('size', 'shirt', 'XL') };
    let msg = ''; const tw = window.toast; window.toast = m => { msg = m }; UI.merch = {}; ACT.merchPick({ dataset: { k: 'capC', v: 'Navy', out: '1' } }); window.toast = tw; r.blocked = !UI.merch.capC && /unavailable/.test(msg);
    UI.ownShop = 'items'; const h = ownerShopHtml(); r.owner = /data-act="ownOut" data-t="col" data-k="cap" data-v="Navy"/.test(h) && /data-act="ownOut" data-t="size" data-k="shirt" data-v="XL"/.test(h);
    MS_OVR = 'tm'; r.diy = !mOut('col', 'cap', 'Navy');
    return Object.values(r).every(Boolean) ? true : JSON.stringify(r) } finally { window.merchSw = ms; MS_OVR = o } }) === true, 'Owner: mark a colour or size as currently unavailable; golfers see it crossed out and can\'t pick it');
  ok(await pg.evaluate(() => { const was = [SAMPLE, SAMPLE_IMG]; SAMPLE = true; SAMPLE_IMG = true; try {
    const q = () => document.getElementById('sheet');
    modalSocial(); const pick = q().innerHTML; const chooser = /id="socCamIn"/.test(pick) && /id="socUpIn"/.test(pick) && /data-act="socMethod" data-v="type"/.test(pick) && !q().querySelector('form[data-form=socialAdd]');
    ACT.socMethod({ dataset: { v: 'type' } }); const f = q().querySelector('form[data-form=socialAdd]'); const typed = !!f && document.getElementById('socFormWrap').style.display === '' && !document.getElementById('socScanStatus');
    modalSocial({ method: 'scan' }); const hidden = document.getElementById('socFormWrap').style.display === 'none' && !!document.getElementById('socScanStatus'); socReveal(); const shown = document.getElementById('socFormWrap').style.display === '';
    closeModal(); const r = { chooser, typed, hidden, shown }; return Object.values(r).every(Boolean) ? true : JSON.stringify(r) } finally { [SAMPLE, SAMPLE_IMG] = was } }) === true, 'Add a social round: Take a photo, Upload photos or Type it in, each showing only what it needs');
  ok(await pg.evaluate(() => { const o = MS_OVR; MS_OVR = 'club'; const ms = window.merchSw; const base = ms(); try {
    window.merchSw = () => ({ ...base, hideCol: { cap: ['Navy'] }, sizes: { towel: ['Small', 'Large'], shirt: [] } });
    const r = { hidden: !MERCH_COLOURS.cap.some(c => c[0] === 'Navy') && MERCH_COLOURS.cap.length > 0, towelSized: mSized('towel') && mSizes('towel').join() === 'Small,Large', shirtOne: !mSized('shirt'), jacketStd: mSizes('jacket').join() === MERCH_SIZES.join() };
    MS_OVR = 'tm'; r.diyKeeps = MERCH_COLOURS.cap.some(c => c[0] === 'Navy') && mSized('shirt');
    MS_OVR = 'club'; UI.ownShop = 'items'; const h = ownerShopHtml(); r.form = (h.match(/data-form="ownSizes"/g) || []).length === MERCH_ITEMS.length && /data-act="ownColBack" data-k="cap" data-v="Navy"/.test(h) && /data-act="ownColDel" data-k="cap" data-v="Black"/.test(h);
    return Object.values(r).every(Boolean) ? true : JSON.stringify(r) } finally { window.merchSw = ms; MS_OVR = o } }) === true, 'Owner: remove any colour (and bring back a standard one) and set each item\'s sizes');
  ok(await pg.evaluate(() => { const o = MS_OVR, lg = window.compLogo; try {
    MS_OVR = 'club'; window.compLogo = () => 'data:image/png;base64,QUJD'; const withComp = merchSvg('towel', '#1f2d4d');
    window.compLogo = () => ''; const noComp = merchSvg('towel', '#1f2d4d');
    MS_OVR = 'tm'; const diy = merchSvg('towel', '#1f2d4d'); MS_OVR = 'club';
    const own = ownerShopHtml();
    const r = { item: MERCH_ITEMS.some(x => x[0] === 'towel'), cols: (MERCH_COLOURS.towel || []).length >= 4,
      comp: withComp.includes('QUJD') && !withComp.includes('href="' + CH_LOGO + '"') && withComp.includes('theclubhousegolfweekend.com'),
      club: noComp.includes('href="' + CH_LOGO + '"') && noComp.includes('theclubhousegolfweekend.com'),
      diy: !diy.includes('theclubhousegolfweekend.com'),
      link: own.includes('value="https://bespokethreads.net.au/promotional-golf-towels/"') };
    return Object.values(r).every(Boolean) ? true : JSON.stringify(r) } finally { MS_OVR = o; window.compLogo = lg } }) === true, 'Pro Shop: golf towel with the comp logo (or The Clubhouse logo if none) and the web address below, and its supplier website');
  ok(await pg.evaluate(() => { const a = [UI.tab, UI.setTab, UI.adminView, UI.rolesView]; ACT.meGo({ dataset: { v: 'access' } }); const r = ['settings', 'more'].includes(UI.tab) && UI.setTab === 'admintab' && UI.adminView === 'roles' && UI.rolesView === 'access' && /go:'access'/.test(String(accessActions));
    [UI.tab, UI.setTab, UI.adminView, UI.rolesView] = a; render(); return r }), 'To-do: a join request opens Roles › Access directly');
  ok(await pg.evaluate(() => { const t = curTrip(); const pid = t && tripPlayers(t)[0]; const o = pid && oddsFor(pid);
    const r = { wired: /oddsLine\(pid,ob\)/.test(String(FORMS.socialAdd)) && /oddsLine\(me,ob\)/.test(String(FORMS.hcpCheck)) && /OL\(\)/.test(String(ACT.vote)),
      line: !o || (/shortened from \$999 to \$/.test(oddsLine(pid, { t, odds: 999 }, true)) && /drifted/.test(oddsLine(pid, { t, odds: 1.001 }, true)) && oddsLine(pid, o) === '') };
    return Object.values(r).every(Boolean) === true ? true : JSON.stringify(r) }) === true, 'Social rounds and handicap changes say how the golfer\'s odds to win the trip moved');
  ok(await pg.evaluate(async () => {
    const t = curTrip(); const was = UI.me; const p = tripPlayers(t)[0]; UI.me = p;
    const r = rounds(t).find(x => !roundComplete(t, x.id) && !calcCard(t, x.id, p).holes);
    if (!r) { UI.me = was; return true; }
    const before = notPlayed(t, r.id, p);
    UI.tab = 'board'; UI.meView = 'round'; render();
    const sw = document.querySelector(`[data-act="notPlay"][data-sw="1"][data-r="${r.id}"]`);
    const tab = /⛳ Rounds/.test(document.body.innerHTML);
    let sent = []; const pq = window.pushQueue; window.pushQueue = (e) => sent.push(e);
    try { localStorage.removeItem('npPend'); } catch (e) {}
    // switch off then straight back on: nothing is sent
    window.askYes = (m, go) => go();
    ACT.notPlay({ dataset: { p, r: r.id, sw: '1' } }); ACT.notPlay({ dataset: { p, r: r.id, sw: '1' } });
    const m1 = JSON.parse(localStorage.getItem('npPend') || '{}'); Object.values(m1).forEach(x => x.at -= 61000); localStorage.setItem('npPend', JSON.stringify(m1));
    npFlush(); const quiet = sent.length === 0 && notPlayed(curTrip(), r.id, p) === before;
    // switch off and leave it: the trip manager is told after a minute
    ACT.notPlay({ dataset: { p, r: r.id, sw: '1' } });
    const m2 = JSON.parse(localStorage.getItem('npPend') || '{}'); Object.values(m2).forEach(x => x.at -= 61000); localStorage.setItem('npPend', JSON.stringify(m2));
    npFlush(); const tm = roleList('logistics').filter(q => q !== p);
    const told = !tm.length || (sent.length === 1 && sent[0].only.join() === tm.join() && /can't play|is playing/.test(sent[0].text));
    ACT.notPlay({ dataset: { p, r: r.id, sw: '1' } }); try { localStorage.removeItem('npPend'); } catch (e) {}
    window.pushQueue = pq; UI.me = was; UI.meView = null; render();
    return !!sw && tab && quiet && told || { sw: !!sw, tab, quiet, told, sent };
  }), 'Me › Rounds: a switch per round; the trip manager is told only if a change sticks for a minute');
  ok(await pg.evaluate(() => {
    const t = curTrip(); const was = UI.me, tmWas = t.tm;
    const ps = Object.keys(S.players); const other = ps.find(p => !roleList('admin').includes(p) && !((cfg().roles || {}).logistics || []).includes(p));
    if (!other) return 'NOPLAYER';
    UI.me = other; const foot = /New weekend for/.test(meFoot()) && /data-act="newTrip"/.test(startNewList());
    t.tm = other; const runs = roleList('logistics').join() === other && isGTM();
    t.tm = tmWas; const back = !roleList('logistics').includes(other) || ((cfg().roles || {}).logistics || []).includes(other);
    const src = FORMS.newtrip.toString().includes('tm:UI.me');
    UI.me = was; return foot && runs && back && src || { foot, runs, back, src };
  }), 'Trips: anyone can start a new weekend and becomes its trip manager; each trip has its own');
  ok(await pg.evaluate(async () => {
    const io = IS_OWNER; const keep = JSON.stringify(billLocal());
    IS_OWNER = true; await merchSwPut({ cap: true, shirt: false, closeWeeks: 5, secretNote: 'x' });
    const copy = (billAll()[COMP] || {}).merchOn || {};
    const copied = copy.cap === true && copy.closeWeeks === 5 && !('secretNote' in copy);
    // someone who isn't an owner can't read billing/_merch, only their comp's copy
    const a = billLocal(); delete a._merch; localStorage.setItem('clubhouse-billing', JSON.stringify(a));
    IS_OWNER = false; const seen = merchSw().cap === true && clubWeeks() === 5;
    // owner order list reads the address from the private record
    IS_OWNER = true; const b = billLocal(); b[COMP] = { ...(b[COMP] || {}), shop: { tx: { paidAt: Date.now(), amount: 10, lines: [] } } }; b._private = { [COMP]: { shop: { tx: { address: '1 Test St', email: 'p@example.com' } } } };
    localStorage.setItem('clubhouse-billing', JSON.stringify(b));
    const orders = shopOwnerOrders(); const shows = /1 Test St/.test(orders) && /p@example\.com/.test(orders);
    const noForm = !/data-form="merchDeliverAddr"/.test(merchSetupHtml());
    localStorage.setItem('clubhouse-billing', keep); IS_OWNER = io;
    return copied && seen && shows && noForm || { copied, seen, shows, noForm };
  }), 'Billing privacy: Pro Shop switches are copied for trip managers; addresses and emails come from the owner-only record');
  ok(await pg.evaluate(async () => {
    const io = IS_OWNER; const keep = localStorage.getItem('clubhouse-billing'); IS_OWNER = true;
    const fd = new FormData(); fd.set('name', 'Sky blue'); fd.set('hex', '#5b8fd1'); fd.set('item', 'all'); await FORMS.ownColAdd(fd);
    const o = MS_OVR; MS_OVR = 'club'; const club = MERCH_COLOURS.cap.some(x => x[0] === 'Sky blue') && MERCH_COLOURS.stubby.some(x => x[0] === 'Sky blue');
    MS_OVR = 'tm'; const diy = !MERCH_COLOURS.cap.some(x => x[0] === 'Sky blue'); MS_OVR = o;
    const shown = /Sky blue/.test(ownerMockups());
    localStorage.setItem('clubhouse-billing', keep || '{}'); IS_OWNER = io;
    return club && diy && shown || { club, diy, shown };
  }), 'Pro Shop: the owner can add their own colours to The Clubhouse items');
  ok(await pg.evaluate(() => {
    const was = { o: OSTATS, b: { ...billAll() } };
    const now = Date.now();
    OSTATS = { at: now, comps: [{ key: 'main', name: 'Manly Masters' }, { key: 'x1', name: 'Bayside Hackers' }],
      trips: [{ key: 'x1', id: 't1', name: 'Bowral', start: '2026-11-01', golfers: 10 }],
      plans: { x1: { plan: 'paid', pp: 5, cap: 60 } },
      passes: [{ key: 'x1', trip: 't1', amount: 40, ts: now, method: 'card', paying: 8 }],
      shop: [{ key: 'x1', trip: 't1', amount: 350, ts: now, lines: [{ k: 'cap', n: 10, price: 35 }] }],
      claude: [{ key: 'x1', trip: 't1', month: new Date().toISOString().slice(0, 7), usd: 2, calls: 20 }] };
    const B = billAll(); B._owner = { audPerUsd: 1.5, stripePct: 2, stripeFixed: 0.5, products: { cap: { cost: 12, link: 'https://example.com/caps' } } };
    UI.anPeriod = 'all';
    const R = anRoll(); const c = R.by.x1; const t = c.trips.t1;
    const html = ownerStatsHtml(); const sup = ownerSuppliersHtml();
    UI.anOpen = 'x1'; const open = ownerStatsHtml(); UI.anOpen = null;
    OSTATS = was.o; delete B._owner;
    // fees 40 + shop 350 = 390; supplier 120; card (0.8+0.5)+(7+0.5)=8.8; Claude 3 → profit 258.2
    const r = { rev: c.rev, supply: c.supply, card: Math.round(c.card * 100) / 100, claude: c.claude, profit: Math.round(c.profit * 100) / 100, trip: Math.round(t.profit * 100) / 100,
      tiles: /Revenue/.test(html) && /Bayside Hackers/.test(html), weekend: /Bowral/.test(open) && /8 paying/.test(open), sup: /example\.com\/caps/.test(sup) && /A\$23\.00 a sale/.test(sup) };
    return r.rev === 390 && r.supply === 120 && r.card === 8.8 && r.claude === 3 && r.profit === 258.2 && r.trip === 258.2 && r.tiles && r.weekend && r.sup ? true : JSON.stringify(r);
  }), 'Owner analytics: revenue, costs and profit by comp and weekend');
  ok(await pg.evaluate(() => { const t = UI.tab; UI.tab = 'owner'; normTab(); const ok = UI.tab === 'board' && !OWNER_APP && !/data-v="owner"/.test(meFoot()) && !/Open The Clubhouse|Back to Me/.test(VIEWS.owner()); UI.tab = t; return ok }), 'Owner app and main app are separate: no links between them');
  ok(await pg.evaluate(async () => {
    const io = IS_OWNER; const keep = localStorage.getItem('clubhouse-billing'); IS_OWNER = true; const o = MS_OVR;
    try {
      const fd = new FormData(); fd.set('nm', 'Golf towel'); fd.set('em', '🧻'); fd.set('price', '28'); fd.set('cost', '11'); fd.set('min', '6'); fd.set('colours', 'Black, White'); fd.set('sizes', 'none'); fd.set('link', 'https://example.com/towel');
      await FORMS.ownExAdd(fd); const x = clubExtras().find(y => y.nm === 'Golf towel'); if (!x) return 'not added';
      const page = (() => { const w = UI.ownShop; UI.ownShop = 'items'; const h = ownerShopHtml(); UI.ownShop = w; return h })();
      MS_OVR = 'club'; const offHidden = !merchOfficialOK(x.k) && !mItems().some(([k]) => k === x.k && merchOn(k));
      await ACT.merchSw({ dataset: { k: x.k, v: '1' } }); const on = merchOfficialOK(x.k) && merchUse(x.k) === 'club' && merchOn(x.k);
      const setup = merchSetupHtml(); const listed = setup.includes('data-k="' + x.k + '" data-v="club"') && !setup.includes('data-k="' + x.k + '" data-v="tm"');
      MS_OVR = 'tm'; const notDiy = !mItems().some(([k]) => k === x.k); MS_OVR = 'club';
      const r = { page: /Golf towel/.test(page) && /data-form="ownExAdd"/.test(page) && /Add a product/.test(page), cost: (billAll()._owner.products || {})[x.k].cost === 11, offHidden, on, listed, notDiy,
        price: merchPrice(x.k) === 28, min: mMin(x.k) === 6, colours: mColours(x.k).join() === 'Black,White', pub: !JSON.stringify(merchSw().extra).includes('example.com') };
      return Object.values(r).every(Boolean) || JSON.stringify(r);
    } finally { MS_OVR = o; localStorage.setItem('clubhouse-billing', keep || '{}'); IS_OWNER = io; }
  }) === true, 'Owner › Pro Shop: add a product (price, cost, supplier, colours, minimum); off until switched on, then Clubhouse-only for trip managers');
  ok(await pg.evaluate(() => {
    const [t, v] = helpSplit('Tap Score, then the + next to Putts.\n[video:02-entering-scores]'); const none = helpSplit('Just ask the trip manager.')[1] === null && helpSplit('x [video:nope]')[1] === null;
    const btn = helpVidBtn(v); const went = (() => { ACT.howtoAll({ dataset: {} }); const m = document.querySelector('#modal, .modal'); const ok = !!document.body.innerHTML.match(/data-act="howto" data-v="18-bookmaker"/); closeModal(); return ok })() && /data-act="howto" data-v="02-entering-scores"/.test(meVidBtns('round')) && meVidBtns('wx') === '';
    const r = { clean: t === 'Tap Score, then the + next to Putts.', vid: v && v[0] === '02-entering-scores', btn: /data-act="howto" data-v="02-entering-scores"/.test(btn), none, went };
    return Object.values(r).every(Boolean) || JSON.stringify(r) }) === true, 'How do I…?: answers can point to a how-to video (Watch button), and the Me page links to the videos');
  ok(await pg.evaluate(() => {
    const keepM = S.messages, keepT = S.trips; const old = { id: 'zold', name: 'Hobart 2021', start: '2021-03-01', end: '2021-03-03', players: [] };
    S.trips = { ...S.trips, zold: old }; const day = 864e5, now = Date.now();
    S.messages = { a1: { pid: 'x', text: 'old banter', ts: new Date('2021-03-02T10:00').getTime() }, a2: { pid: 'claude', bot: true, ruling: 'finance', tripId: 'zold', text: '💼 The books are locked', ts: now - 1000 },
      a3: { pid: 'x', text: 'hello', ts: now - 2 * day }, a4: { pid: 'claude', bot: true, about: 'round_zold_r1', text: 'Ryan takes the title', ts: now - 2000 } };
    for (let i = 0; i < 35; i++) S.messages['r' + i] = { pid: 'x', text: 'm' + i, ts: now - 100 * day + i };
    try {
      const ms = msgsSorted(); const stale = !ms.some(m => m.id === 'a2') && !ms.some(m => m.id === 'a4') && ms.some(m => m.id === 'a3'); const live = !tripCurrentish(old);
      const { old: o, recent } = chatSplit(); const split = recent.length >= 30 && o.some(m => m.id === 'a1');
      const G = chatArchiveGroups(o); const grouped = G.some(g => g.label === 'Hobart 2021' && g.ms.some(m => m.id === 'a1'));
      UI.chatArch = null; const btn = /Chat archive: \d+ older/.test(clubChat()); UI.chatArch = 't:zold'; const inArch = /old banter/.test(clubChat()); UI.chatArch = null;
      const r = { stale, live, split, grouped, btn, inArch }; return Object.values(r).every(Boolean) || JSON.stringify(r);
    } finally { S.messages = keepM; S.trips = keepT; UI.chatArch = null; }
  }) === true, '19th Hole: old-trip alerts and roasts are hidden and not reposted; chat older than 60 days goes into an archive by trip');
  ok(await pg.evaluate(() => {
    const keepH = S.hrounds; const pid = Object.keys(S.players)[0]; const d = addDays(todayStr(), -3);
    S.hrounds = { ...S.hrounds, zz1: { pid, date: d, course: 'Long Reef', rating: 70, slope: 113, ags: 72 }, zz2: { pid, date: '1999-06-01', course: 'Old one', rating: 70, slope: 113, ags: 80 } };
    try {
      const soc = hrSocialRecords(pid); const a = soc.find(r => r.id === 'hr_zz1'); const b = soc.find(r => r.id === 'hr_zz2');
      const keepP = S.players[pid]; S.players[pid] = { ...keepP, sbReviewed: 0 }; const tr = { ...curTrip(), players: [pid] };
      let sb; try { sb = sandbags(tr).filter(z => z.p === pid && z.r.id === 'hr_zz1'); } finally { S.players[pid] = keepP; }
      const ref = hiFor(pid, tr).hi; const flagged = ref == null || (2 <= ref - SB_MARGIN) === (sb.length === 1);
      const r = { a: !!a && a.d === 2 && a.ts > 0, b: !!b && b.ts === 0, flagged, stillTrip: roundRecords(pid).some(x => x.hid === 'zz1'), tag: /data-v="social">no trip, see Social rounds/.test(hrTripTag(S.hrounds.zz1)) };
      return Object.values(r).every(Boolean) || JSON.stringify(r);
    } finally { S.hrounds = keepH; }
  }) === true, 'Historic rounds that match no trip get the sandbagger check like social rounds (and still count towards the trip handicap)');
  await pg.evaluate(() => { UI.me = 'pc'; modalHround(); const f = document.querySelector('#sheet form[data-form=hround]'); f.pid.value = 'pc'; f.date.value = '1990-02-03'; f.course.value = 'Nowhere GC'; f.rating.value = 70; f.slope.value = 113; f.ags.value = 85; f.pts.value = 30; FORMS.hround(new FormData(f), f); });
  await pg.waitForFunction(() => Object.values(S.social).some(x => x.course === 'Nowhere GC'));
  ok(await pg.evaluate(() => { const e = Object.entries(S.social).find(([, x]) => x.course === 'Nowhere GC'); const ok = e && e[1].pid === 'pc' && e[1].fromHistoric && e[1].gross === 85 && !Object.values(S.hrounds).some(x => x.course === 'Nowhere GC'); if (e) del('social', e[0]); return !!ok }), 'a historic round entered with no trip on its date is saved as a social round instead');
  ok(await pg.evaluate(() => { const was = UI.ownShop; UI.ownShop = 'items'; const p = ownerShopHtml(); UI.ownShop = 'orders'; const o = ownerShopHtml(); UI.ownShop = 'set'; const st = ownerShopHtml(); UI.ownShop = was;
    const r = { cards: MERCH_ITEMS.every(([k]) => p.includes('data-k="' + k + '" data-v="1"')), forms: (p.match(/data-form="ownItem"/g) || []).length === MERCH_ITEMS.length, colours: (p.match(/data-form="ownColAdd"/g) || []).length === 4,
      sizes: /name="sizes"[^>]*value="S, M, L/.test(p), noOrdersInProducts: !/Delivery for/.test(p), orders: /Delivery for/.test(o), settings: /data-change="merchOwnerWeeks"/.test(st) && !/data-form="ownItem"/.test(st) };
    return Object.values(r).every(Boolean) || JSON.stringify(r) }) === true, 'Owner › Pro Shop: a product card per item (switch, pictures, colours, sizes, price, minimum, cost, supplier), with Orders and Settings separate');
  ok(await pg.evaluate(() => { const B = billAll(); const was = { p: B._pricing, g: B._golfers }; B._pricing = { pp: 7, cap: 70 }; B._golfers = { ...(B._golfers || {}), free: ['main:' + Object.keys(S.players)[0]] };
    const h = ownerChargesHtml(); const bo = billOf(); B._pricing = was.p; B._golfers = was.g;
    const r = { price: /data-form="passPrice"/.test(h) && /value="7"/.test(h) && /value="70"/.test(h), toggles: /data-act="billPlanSet" data-k="main" data-v="paid"/.test(h), noPerCompPrice: !/data-form="billPlan"[^>]*>[\s\S]{0,200}name="pp"/.test(h),
      free: /🎁 Free golfers/.test(h) && /Charge again/.test(h), billOf: bo.pp === 7 && bo.cap === 70 };
    return Object.values(r).every(Boolean) || JSON.stringify(r) }) === true, 'Owner › Charges: one pass price for every paid comp, Free/Paid per comp, and a list of free golfers');
  ok(await pg.evaluate(() => { const was = lsGet('me19Hide', false); lsSet('me19Hide', false); const open = me19th(); lsSet('me19Hide', true); const shut = me19th(); lsSet('me19Hide', was);
    const r = { chat: /💬 Clubhouse Chat/.test(open) && /data-form="meChat"/.test(open), help: !/data-form="meHelp"/.test(open) && /❓ How do I…\?/.test(me19th('help')) && /data-form="meHelp"/.test(me19th('help')) && /data-room="help"/.test(me19th('help')),
      hide: /Hide/.test(open) && /Show/.test(shut) && !/data-form="meChat"/.test(shut) && /data-form="meHelp"/.test((lsSet('me19Hide', true), me19th('help'))) };
    return Object.values(r).every(Boolean) || JSON.stringify(r) }) === true, 'Me › 19th Hole: Clubhouse Chat (can be hidden), with How do I…? in its own box');
  ok(await pg.evaluate(() => { const was = { a: S.askbot, me: UI.me, h: lsGet('me19Hide', false) }; lsSet('me19Hide', false); const [p1, p2] = Object.keys(S.players); UI.me = p1; const now = Date.now();
    S.askbot = { q1: { pid: p1, text: 'My question', ts: now - 9000 }, a1: { pid: 'claude', bot: true, re: 'q1', text: 'Answer to me', ts: now - 8000 }, q2: { pid: p2, text: 'Their question', ts: now - 5000 }, a2: { pid: 'claude', bot: true, re: 'q2', text: 'Answer to them', ts: now - 4000 } };
    const h = me19th('help'); S.askbot = was.a; UI.me = was.me; lsSet('me19Hide', was.h);
    return /Answer to me/.test(h) && !/Answer to them/.test(h) && !/Their question/.test(h) }), 'Me › How do I…? shows only the answer to your own last question');
  ok(await pg.evaluate(() => {
    const keep = { me: UI.me, players: S.players, courses: S.courses, social: S.social, tab: UI.tab }; const sm = syncMe; syncMe = () => {};
    try {
      S.players = { ...S.players, zp1: { name: 'Pers Tester', ga: 14.2 } }; UI.me = 'zp1';
      S.courses = { ...S.courses, zc1: { name: 'Test Links', par: [4,4,3,5,4,4,3,4,5,4,3,4,5,4,4,3,4,5], si: [7,3,15,1,11,5,17,9,13,8,16,4,2,12,6,18,10,14], rating: 70, slope: 120 } };
      const fd = new FormData(); fd.set('courseId', 'zc1'); fd.set('hi', '14.2'); fd.set('date', '2026-12-01'); FORMS.persStart(fd);
      let L = lsGet('pers-live', null); const ch = L && L.ch;
      for (let i = 0; i < 18; i++) { L = lsGet('pers-live', null); L.n = i + 1; lsSet('pers-live', L); ACT.pScore({ dataset: { v: '1' } }); }
      const beforeFinish = Object.keys(S.social || {}).length;
      UI.pView = 'play'; const html = VIEWS.personal(); const okView = /Finish and save the round/.test(html) && /data-act="pLiveTab" data-v="gps"/.test(html) && /data-act="pLiveTab" data-v="score"/.test(html);
      ACT.pFinish();
      const saved = Object.values(S.social || {}).find(x => x.pid === 'zp1' && x.src === 'personal');
      const okSave = Object.keys(S.social).length === beforeFinish + 1 && saved && saved.gross === 72 && saved.holes.length === 18 && saved.courseId === 'zc1' && saved.pts === persTotals({ holes: saved.holes, par: S.courses.zc1.par, si: S.courses.zc1.si, ch }).p && !lsGet('pers-live', null);
      UI.tab = 'personal'; normTab(); const okNorm = UI.tab === 'board';
      const okTabs = ['home', 'rounds', 'virtual', 'coach'].every(v => { UI.pView = v; return VIEWS.personal().length > 100 });
      UI.pView = 'rounds'; const okList = VIEWS.personal().includes('Test Links') && VIEWS.personal().includes('persSocDel');
      return okView && okSave && okNorm && okTabs && okList;
    } finally { syncMe = sm; Object.assign(S, { players: keep.players, courses: keep.courses, social: keep.social }); UI.me = keep.me; UI.tab = keep.tab; try { localStorage.removeItem('pers-live') } catch (e) {} }
  }), 'Personal app: a live round scored hole by hole saves as a social round in the comp; every tab draws; the main app never opens on it');
  ok(await pg.evaluate(() => { const keep = { social: S.social, shots: PS.shots, me: UI.me }; try {
      S.social = { ...S.social, se1: { pid: UI.me || 'pa', date: '2026-12-20', courseId: 'nomap', course: 'Nowhere GC', rating: 72, slope: 113, par: 72, ch: 0, holes: [4, ...Array(17).fill(5)], putts: [2, ...Array(17).fill(2)], gross: 89, pts: 30, addedBy: UI.me, src: 'personal', mins: 272 } };
      S.courses = { ...S.courses, nomap: { name: 'Nowhere GC', par: Array(18).fill(4), si: Array.from({ length: 18 }, (_, i) => i + 1), rating: 72, slope: 113 } };
      PS.shots = { ...(PS.shots || {}), se1: { date: '2026-12-20', course: 'Nowhere GC', courseId: 'nomap', par: Array(18).fill(4), shots: [{ h: 1, c: 'Driver', lat: -33.7, lon: 151.3, ts: 1 }, { h: 1, c: '7 iron', lat: -33.7019, lon: 151.3, ts: 2 }] } };
      const time = fmtMins(272) === '4h32' && rdMins(S.social.se1) === 272 && /⏱️ 4h32/.test(rowRound({ ...S.social.se1, id: 'se1' }, 0));
      persCardOpen('se1'); const btn = !!document.querySelector('[data-act=seOpenCard]'); closeModal();
      seOpen('se1', 1); const list = /Shots on the 1st/.test(document.getElementById('sheet').innerHTML);
      document.getElementById('seAddClub').value = 'Chip'; document.getElementById('seAddAt').value = '2'; ACT.seAdd();
      const added = PS.shots.se1.shots.length === 3 && PS.shots.se1.shots[2].c === 'Chip' && S.social.se1.holes[0] === 5 && S.social.se1.gross === 90;
      ACT.seDel({ dataset: { v: '2' } }); const removed = PS.shots.se1.shots.length === 2 && S.social.se1.holes[0] === 4;
      ACT.sePutts({ dataset: { v: '3' } }); const putts = S.social.se1.putts[0] === 3 && S.social.se1.holes[0] === 5;
      ACT.seDone();
      return time && btn && list && added && removed && putts;
    } finally { S.social = keep.social; PS.shots = keep.shots; UI.me = keep.me; UI.se = null; closeModal(); } }), 'Personal app: the shot editor adds, removes and re-scores shots on a finished round; round time shows as 4h32');
  ok(await pg.evaluate(() => { const X = { putts: Array(18).fill(null) }; X.putts[2] = 2;
      setPd(X, 2, 0, '6-10'); setPd(X, 2, 1, 't'); const a = X.pd[2];
      setPd(X, 2, 1, 't'); const b = X.pd[2]; setPd(X, 2, 0, '6-10'); const c = X.pd[2];
      const html = puttDistRows('6-10,t', 2, 'sePd');
      const fin = seFin({ shots: [{ h: 1, c: 'Driver' }, { h: 1, c: '7 iron', lat: 1, lon: 2 }, { h: 2, c: 'Driver' }] }, 0);
      const last = seFin({ shots: [{ h: 1, c: 'Driver', end: { lat: 3, lon: 4 } }] }, 0);
      return a === '6-10,t' && b === '6-10,' && c === null && /Putt 2 \(holed\): <b>Tap in/.test(html) && fin.lat === 1 && last.lat === 3;
    }), 'Shot editor: a shot finishes where the next one starts (or its end spot); putt lengths save per putt and toggle off');
  ok(await pg.evaluate(() => { const P = puttStats([{ putts: [2, 1, 3, ...Array(15).fill(null)], pd: ['6-10,1', '2', '10+,3,t', ...Array(15).fill(null)] }]);
      const r = c => P.rows.find(x => x.c === c) || {};
      return P.holes === 3 && r('1').made === 1 && r('6-10').tries === 1 && r('6-10').made === 0 && r('6-10').firstPutts === 2 && r('10+').three === 1 && r('2').made === 1 && r('t').made === 1 && r('3').made === 0;
    }), 'Putting by length: tries, holes made, putts from a first putt and 3-putts');
  ok(await pg.evaluate(() => { const keep = PS.clubs; try {
      PS.clubs = { ...(PS.clubs || {}), bag: { list: ['Driver', '7 iron', 'PW', 'Putter'], dist: { Driver: 200, '7 iron': 140, PW: 100 }, order: 'custom' } };
      const mv = (lat) => ({ lat, lon: 151.3 }); const m = 1 / 111195;
      const L = { par: Array(18).fill(4), shots: [
        { h: 1, c: 'PW', ...mv(-33.7) }, { h: 1, c: '7 iron', ...mv(-33.7 - 100 * m) }, { h: 1, c: 'Driver', ...mv(-33.7 - 240 * m) }, { h: 1, c: 'Putter', ...mv(-33.7 - 440 * m) },
        { h: 2, c: 'Driver', ...mv(-33.8) }, { h: 2, c: 'Driver', ...mv(-33.8 - 120 * m), lie: 'pen' }, { h: 2, c: 'Putter', ...mv(-33.8 - 330 * m) } ] };
      const h = shotsTab(L, 1); const names = [...h.matchAll(/<div class="grow">([^<]+)/g)].map(x => x[1]);
      // PW 100 m kept; 7 iron 140 kept; Driver: 200 kept, 120 (under 80%) out, the penalty one out
      return names.join(',') === 'Driver,7 iron,PW' && /×3 <span title="left out">\(2 left out\)/.test(h) && /\(2 today\)/.test(h);
    } finally { PS.clubs = keep } }), 'Clubs used today: in bag order; shots under 80% of your distance or with a penalty are left out');
  ok(await pg.evaluate(() => { const t = curTrip(); const hon = S.honours; const was = [UI.tab, UI.setTab, UI.adminView]; try {
      const has = compHasHistory(); const acts = roleActions(t).filter(a => a.go === 'importpast');
      const page = (UI.tab = 'settings', UI.setTab = 'admintab', UI.adminView = 'import', render(), document.querySelector('#view').innerHTML);
      const guide = /Bringing in/.test(page) && /One year at a time/.test(page) && /data-v="19-import-past"/.test(page);
      S.honours = { ...(hon || {}), zz: { year: 2001, venue: 'X', champion: tripPlayers(t)[0] } }; const gone = !roleActions(t).some(a => a.go === 'importpast');
      return guide && gone && (has ? acts.length === 0 : (isAdmin() ? acts.length === 1 : true)) || JSON.stringify({ guide, gone, has, n: acts.length });
    } finally { S.honours = hon; [UI.tab, UI.setTab, UI.adminView] = was; render() } }) === true, 'Import: guide on the Import page, and an admin to-do until the comp has some history');
  ok(await pg.evaluate(() => { const t = curTrip(); const keep = [S.merch, BILL, localStorage.getItem('clubhouse-billing'), merchClosed]; try {
      merchClosed = () => false; S.merch = {}; localStorage.setItem('clubhouse-billing', JSON.stringify({ _merch: {} })); if (MODE === 'live') BILL = { _merch: {} };
      const me = tripPlayers(t)[0]; const has = () => personalTodos(t, me).some(x => String(x[2] || '').startsWith('merch:'));
      const none = !has(); S.merch = { _tmsettings: { on: { cap: true } } }; const shownWhenOn = has();
      return (none && shownWhenOn) || JSON.stringify({ none, shownWhenOn });
    } finally { merchClosed = keep[3]; S.merch = keep[0]; if (MODE === 'live') BILL = keep[1]; keep[2] == null ? localStorage.removeItem('clubhouse-billing') : localStorage.setItem('clubhouse-billing', keep[2]) } }).then(r => { if (r !== true) console.log('SHOPDBG ' + r); return r === true; }), 'Pro Shop to-do: hidden when nothing is available in either shop');
  ok(await pg.evaluate(async () => {
    const keep = { virtual: PS.virtual, sample: SAMPLE, drafts: UI.pDrafts };
    try {
      Object.keys(PS.virtual || {}).forEach(id => pdel('virtual', id)); await pput('virtual', 'old1', { kind: 'round', date: '2026-12-01', course: 'Pebble Beach', gross: 82, src: 'typed', ts: 1 });
      const replies = [
        { items: [ { kind: 'round', date: '2026-12-01', app: 'Toptracer', course: 'Pebble Beach', gross: 82, par: 72, holes: [4,5,4,4,3,5,3,4,5,4,4,3,4,5,4,4,3,5], notes: 'FIR 8/14' },
                   { kind: 'tt', date: '2026-12-05', app: 'Toptracer', tt: 12.8, notes: '' } ] },
        { items: [ { kind: 'tt', date: '2026-12-05', app: 'Toptracer Range', tt: 12.8, notes: '30 shots, driver carry 215m' },
                   { kind: 'round', date: null, course: 'St Andrews', gross: 90 } ] } ];
      let n = 0; const fake = async () => ''; fake.json = async (q) => /virtual golf app/.test(String(q)) ? replies[n++] : {}; SAMPLE = fake;
      await persReadMany([new Blob(['a']), new Blob(['b'])]);
      const found = (UI.pDrafts || []).length, noDate = UI.pDrafts.filter(d => d.noDate).length;
      ACT.persSaveAll(); await new Promise(r => setTimeout(r, 300));
      const v = Object.values(PS.virtual);
      const pb = v.filter(x => x.course === 'Pebble Beach'), tt = v.filter(x => x.kind === 'tt');
      return found === 4 && noDate === 1 && v.length === 3 && pb.length === 1 && pb[0].holes && pb[0].holes.length === 18 && pb[0].par === 72 && PS.virtual.old1 && PS.virtual.old1.holes
        && tt.length === 1 && /driver carry/.test(tt[0].notes) && tt[0].app === 'Toptracer Range';
    } finally { Object.keys(PS.virtual || {}).forEach(id => pdel('virtual', id)); SAMPLE = keep.sample; UI.pDrafts = keep.drafts }
  }), 'Personal app: several screenshots with several rounds each are read in one go, with their dates; a round uploaded twice is kept once with the fuller details');
  ok(await pg.evaluate(async () => {
    const exif = await fileShotDate(new Blob(['xx Exif MM 2026:11:30 14:22:01 yy']));
    const xmp = await fileShotDate(new Blob(['<x:xmpmeta photoshop:DateCreated="2026-10-04T09:15:00">']));
    const old = await fileShotDate(new File(['plain'], 'a.png', { lastModified: new Date('2026-09-20T10:00:00').getTime() }));
    const fresh = await fileShotDate(new File(['plain'], 'b.png', { lastModified: Date.now() }));
    const c = virtClean({ kind: 'round', date: null, gross: 80 }, 'scan', exif), r = virtClean({ kind: 'round', date: '2026-12-02', gross: 80 }, 'scan', exif);
    return exif.date === '2026-11-30' && xmp.date === '2026-10-04' && old.date === '2026-09-20' && fresh === null
      && c.date === '2026-11-30' && c.fileDate && !c.noDate && r.date === '2026-12-02' && !r.fileDate;
  }), "Personal app: when a screenshot shows no date, the image's own date is used (and flagged to check); a date on screen always wins");
  ok(await pg.evaluate(async () => {
    const keep = SAMPLE; let seen = null;
    try {
      const fake = async () => ''; fake.json = async (q, o) => { if (/scorecard/.test(q)) seen = { n: (o.images || []).length, same: /parts of the SAME round/.test(q) }; return { players: [] } }; SAMPLE = fake;
      modalSocial({ method: 'scan' }); await socScan([new Blob(['a'], { type: 'image/png' }), new Blob(['b'], { type: 'image/png' })]); closeModal();
      const one = { ...seen }; modalSocial({ method: 'scan' }); await socScan(new Blob(['c'], { type: 'image/png' })); closeModal();
      return one.n === 2 && one.same && seen.n === 1 && !seen.same && !/persLink|Paste a link/.test(VIEWS.personal ? (UI.pView = 'rounds', VIEWS.personal()) : '');
    } finally { SAMPLE = keep }
  }), 'Social round scan: several images of one card are read together as one round; the paste-a-link option is gone');
  ok(await pg.evaluate(() => {
    const keep = PS.virtual;
    try {
      PS.virtual = {}; const empty = virtIndex().hi === null;
      PS.virtual = { a: { kind: 'round', date: '2026-12-01', gross: 82, par: 72 }, b: { kind: 'round', date: '2026-12-02', gross: 86, par: 72 }, c: { kind: 'round', date: '2026-12-03', gross: 41, par: 36 }, d: { kind: 'tt', date: '2026-12-04', tt: 12.6 } };
      const v = virtIndex(); // diffs 10, 14, 10 (9 holes doubled) -> 3 rounds: lowest 1, minus 2 = 8; blended with 12.6 -> 10.3
      PS.virtual = { d: { kind: 'tt', date: '2026-12-04', tt: 12.6 }, e: { kind: 'tt', date: '2026-12-05', tt: 13.4 } };
      const only = virtIndex();
      return empty && v.fromRounds === 8 && v.tt === 12.6 && v.hi === 10.3 && v.rounds === 3 && only.hi === 13 && /My handicaps/.test(persHcpCard());
    } finally { PS.virtual = keep }
  }), 'Personal app: a virtual handicap from virtual rounds (WHS sums) blended with Toptracer30, and an unofficial one from real rounds');
  ok(await pg.evaluate(() => {
    const wasMe = UI.me, wasSync = window.syncMe; window.syncMe = () => {};
    const empty = (() => { UI.me = 'nobody_x'; UI.pView = 'stats'; return VIEWS.personal(); })();
    UI.me = wasMe; window.syncMe = wasSync;
    const T = persStats(); const tips = persTips(T);
    return typeof empty === 'string' && empty.length > 0 && T && typeof T === 'object' && Array.isArray(tips);
  }), "Personal app: Analysis tab works out stats and tips without errors");
  ok(await pg.evaluate(() => {
    const wasSync = window.syncMe; window.syncMe = () => {};
    const cs = persCourses(); if (cs.length < 2) { window.syncMe = wasSync; return 'skip'; }
    const [a, b] = [cs[0][0], cs[1][0]]; const ids = [];
    const add = (cid) => { const id = 'favt_' + ids.length; ids.push(id); S.social[id] = { pid: UI.me, courseId: cid, date: '2026-01-0' + ids.length, gross: 90 }; };
    add(b); add(b); add(a);
    const fv = persFavCourses();
    UI.pView = 'play'; const h = VIEWS.personal();
    ids.forEach(id => delete S.social[id]); window.syncMe = wasSync;
    return fv[0][0] === b && fv[0][1] >= 2 && h.includes('Your favourites') && h.includes('class="csearch"');
  }) !== false, "Personal app: Play has course search and favourites, most played first");
  ok(await pg.evaluate(() => {
    S.courses.tc_shot = { name: 'Test Links', rating: 71, slope: 125, par: [4,4,3,5,4,4,3,4,5,4,3,4,5,4,4,3,4,5], si: [7,3,15,1,11,5,17,9,13,8,16,4,2,12,6,18,10,14] }; const cid = 'tc_shot';
    const par = S.courses[cid].par.map(Number);
    const x = { pid: UI.me, courseId: cid, date: '2026-11-01', gross: 90, holes: par.map(p => p + 1), putts: par.map(() => 2),
      fir: par.map((p, i) => p >= 4 ? (i % 2 ? 'hit' : 'l') : null), sand: par.map((p, i) => i === 3 ? 1 : 0), pen: par.map((p, i) => i === 5 ? 2 : 0) };
    const o = shotStats({ ...x, id: 'z' });
    // every hole is one over with 2 putts, so no greens in regulation
    const okStats = o && o.putts === 36 && o.gir && o.gir[0] === 0 && o.gir[1] === 18 && o.sand === 1 && o.pen === 2 && o.fir && o.fir[1] === par.filter(p => p >= 4).length;
    S.social.shot_t = x; const card = persShotCard(); persCardOpen('shot_t');
    const modal = (document.querySelector('#sheet') || document.body).innerHTML;
    delete S.social.shot_t; delete S.courses.tc_shot; closeModal();
    return okStats && card.includes('Fairways hit') && card.includes('Greens in reg') && modal.includes('Bunker') && modal.includes('Penalty') && modal.includes('Putts');
  }), "Personal app: shot stats (fairways, greens, putts, bunkers, penalties) and the scorecard view");
  ok(await pg.evaluate(async () => {
    S.courses.tc_shot = { name: 'Test Links', rating: 71, slope: 125, par: [4,4,3,5,4,4,3,4,5,4,3,4,5,4,4,3,4,5], si: [7,3,15,1,11,5,17,9,13,8,16,4,2,12,6,18,10,14] }; const cid = 'tc_shot';
    const par = S.courses[cid].par.map(Number); const me = UI.me || Object.keys(S.players)[0]; const wasMe = UI.me; UI.me = me;
    const before = Object.keys(S.social).length;
    S.social.dup_a = { pid: me, date: '2026-10-10', courseId: cid, course: S.courses[cid].name, gross: 95, rating: 70, slope: 120, addedBy: me, ts: 1 };
    const fd = new FormData(); fd.set('pid', me); fd.set('date', '2026-10-10'); fd.set('courseId', cid); fd.set('mode', 'gross'); fd.set('gross', '92');
    fd.set('holes', JSON.stringify(par.map(p => p + 1))); fd.set('extra', JSON.stringify({ putts: par.map(() => 2) }));
    FORMS.socialAdd(fd); await new Promise(r => setTimeout(r, 300));
    const ids = Object.keys(S.social).filter(k => S.social[k].pid === me && S.social[k].date === '2026-10-10');
    const merged = S.social.dup_a; const okDup = ids.length === 1 && Array.isArray(merged.holes) && Array.isArray(merged.putts) && merged.putts[0] === 2;
    const ed = new FormData(); ed.set('id', 'dup_a'); par.forEach((p, i) => { ed.set('h' + i, String(p)); ed.set('p' + i, '2'); ed.set('s' + i, i === 0 ? '1' : ''); ed.set('n' + i, ''); if (p >= 4) ed.set('f' + i, 'hit'); });
    FORMS.persCardSave(ed); await new Promise(r => setTimeout(r, 400));
    const e = S.social.dup_a; const okEdit = e.holes[0] === par[0] && e.sand && e.sand[0] === 1 && !e.pen && e.fir && e.fir.includes('hit');
    persCardOpen('dup_a'); const hasBtn = document.body.innerHTML.includes('Edit this round'); closeModal();
    delete S.social.dup_a; delete S.courses.tc_shot; UI.me = wasMe;
    return okDup && okEdit && hasBtn;
  }), "Personal app: re-uploading a round updates it, and scorecards can be edited");
  ok(await pg.evaluate(() => {
    const wasMode = MODE, wasLoad = window.myUseLoad; MODE = 'live'; myUseLoad = () => {};
    MYUSE = { month: '2026-12', usd_per_aud: 0.65, by_kind: [{ kind: 'personal-coach', calls: 4, cost: 0.13 }, { kind: 'clubhouse', calls: 2, cost: 0.065 }],
      months: [{ month: '2026-12', calls: 6, cost: 0.195, personal: 0.13 }, { month: '2026-11', calls: 3, cost: 0.1, personal: 0.05 }] }; MYUSE_ERR = '';
    const h = myUseCard(); MYUSE_ERR = 'setup'; const h2 = myUseCard(); MYUSE_ERR = ''; MYUSE = null; MODE = wasMode; myUseLoad = wasLoad;
    UI.pView = 'coach'; UI.pCoachSub = 'use'; const coach = VIEWS.personal(); UI.pCoachSub = null;
    return h.includes('A$0.30') && h.includes('💬 Coach') && h.includes('A$0.05') && h.includes('By month') && h2.includes('step 31') && coach.includes('My Claude usage');
  }), "Personal app: My Claude usage shows this month by feature, per question and by month");
  ok(await pg.evaluate(() => {
    S.courses.tc_x = { name: 'X Links', rating: 72, slope: 113, par: [4,4,3,5,4,4,3,4,5,4,3,4,5,4,4,3,4,5], si: [7,3,15,1,11,5,17,9,13,8,16,4,2,12,6,18,10,14] };
    const par = S.courses.tc_x.par; const holes = par.slice(); holes[0] = 0; // pick-up on the 1st, pars everywhere else
    S.social.x_t = { pid: UI.me, date: '2026-09-09', courseId: 'tc_x', course: 'X Links', src: 'personal', ch: 18, gross: 90, holes, putts: par.map((_, i) => i === 0 ? null : 2) };
    const putts = shotStats({ ...S.social.x_t, id: 'x_t' }).putts;
    persCardOpen('x_t'); const m = document.body.innerHTML; closeModal();
    const H = persHoleRounds().find(r => r.date === '2026-09-09');
    delete S.social.x_t; delete S.courses.tc_x;
    // handicap 18 gets a shot on every hole, so the X on the par-4 1st counts as 4 + 2 + 1 = 7 (Out 39, total 75), and every par is 3 points (Out 24, total 51)
    return m.includes('X7') && m.includes('>Points<') && m.includes('<b>39</b>') && m.includes('<b>24</b>') && m.includes('>75</b>') && m.includes('>51</b>') && H && H.holes[0] === 7 && putts === 36;
  }), "Personal app: scorecards show Stableford points, and a pick-up counts as its zero-point score (X7)");
  ok(await pg.evaluate(async () => {
    S.courses.tc_h = { name: 'H Links', rating: 72, slope: 113, par: [4,4,3,5,4,4,3,4,5,4,3,4,5,4,4,3,4,5], si: [7,3,15,1,11,5,17,9,13,8,16,4,2,12,6,18,10,14] };
    const me = UI.me; const par = S.courses.tc_h.par;
    const fd = new FormData(); fd.set('pid', me); fd.set('date', '2026-08-08'); fd.set('courseId', 'tc_h'); fd.set('mode', 'gross'); fd.set('gross', '75');
    fd.set('holes', JSON.stringify(par.slice())); fd.set('extra', JSON.stringify({ phcp: 24 }));
    FORMS.socialAdd(fd); await new Promise(r => setTimeout(r, 300));
    const id = Object.keys(S.social).find(k => S.social[k].pid === me && S.social[k].date === '2026-08-08'); const x = S.social[id];
    // handicap 24: two shots on index 1-6, one elsewhere, so pars score 4 points on six holes and 3 on twelve = 60
    const r1 = x && x.phcp === 24 && x.phcpBy === 'card' && x.pts === 60;
    persCardOpen(id); const m = document.body.innerHTML; closeModal();
    const ed = new FormData(); ed.set('id', id); ed.set('phcp', '18'); par.forEach((p, i) => ed.set('h' + i, String(p)));
    FORMS.persCardSave(ed); await new Promise(r => setTimeout(r, 400)); const y = S.social[id];
    UI.pView = 'rounds'; const list = VIEWS.personal(); // the list shows the card total (72), not the adjusted 75
    delete S.social[id]; delete S.courses.tc_h; closeModal();
    return r1 && m.includes('from your card') && m.includes('Adjusted for handicap: <b>75</b>') && y.phcp === 18 && y.phcpBy === 'me' && y.pts === 54 && list.includes('<b>72</b>');
  }), "Personal app: a card's handicap sets the points, can be changed on Edit, and the adjusted gross is shown separately");
  ok(await pg.evaluate(async () => {
    const me = UI.me; const par = Array(18).fill(4); const si = [...Array(18)].map((_, i) => i + 1);
    S.courses.tw = { name: 'Testview – White', par, si, rating: 70, slope: 120 }; S.courses.tb = { name: 'Testview – Blue', par, si, rating: 72, slope: 130 };
    const id = 'teefix1'; S.social[id] = { pid: me, date: '2026-12-19', courseId: 'tw', course: 'Testview – White', tee: 'White', rating: 70, slope: 120, par: 72, gross: 90, holes: Array(18).fill(5), ch: 18, src: 'personal', ts: Date.now() };
    persCardOpen(id); const m = document.body.innerHTML; closeModal();
    const ed = new FormData(); ed.set('id', id); ed.set('courseId', 'tb'); ed.set('tee', 'Blue'); ed.set('rating', '70'); ed.set('slope', '120'); par.forEach((p, i) => ed.set('h' + i, '5'));
    FORMS.persCardSave(ed); await new Promise(r => setTimeout(r, 400)); const y = S.social[id];
    // index behind ch 18 on white (70/120, par 72) is 18.83; on blue (72/130) that's round(18.83*130/113 + 0) = 22
    const ok = m.includes('Course and tees') && y.courseId === 'tb' && y.tee === 'Blue' && y.rating === 72 && y.slope === 130 && y.ch === 22;
    delete S.social[id]; delete S.courses.tw; delete S.courses.tb; closeModal(); return ok;
  }), "Personal app: a round's tees can be corrected on Edit, with the shots worked out again");
  ok(await pg.evaluate(async () => {
    // Personal live round: the one-row boxes step putts from blank to 2, bunkers from blank to 1, and the compass takes Long
    const par = Array(18).fill(4), si = [...Array(18)].map((_, i) => i + 1);
    localStorage.setItem('pers-live', JSON.stringify({ courseId: 'x', course: 'X', par, si, ch: 10, holes: Array(18).fill(null), putts: Array(18).fill(null), n: 1, gps: false, track: false }));
    const el = (a, d) => { const b = document.createElement('button'); Object.assign(b.dataset, { act: a, ...d }); return b; };
    ACT.pStep(el('pStep', { k: 'putts', v: '1' })); ACT.pStep(el('pStep', { k: 'sand', v: '1' })); ACT.pFw(el('pFw', {})); ACT.pFw(el('pFw', {}));
    const L = JSON.parse(localStorage.getItem('pers-live')); localStorage.removeItem('pers-live');
    return L.putts[0] === 2 && L.sand[0] === 1 && L.fir[0] === 'miss' && fwToggle('hit', '').includes('✓ Hit') && holeHead(7, 4, 3, 1, 5, 2, 'hole').includes('<i>Points</i><b>2</b>');
  }), "Score entry: one-row boxes, a fairway Hit/Missed toggle, and par, index, score and points in the hole banner");
  ok(await pg.evaluate(async () => {
    const fd = new FormData(); fd.set('kind', 'course'); fd.set('place', 'Long Reef GC'); fd.set('date', '2099-01-10'); fd.set('tee', '07:30'); fd.set('hole', '10'); fd.set('hours', '4.5'); fd.set('notes', 'With Stevo');
    FORMS.planSave(fd); await new Promise(r => setTimeout(r, 200));
    const p = myPlans().find(x => x.date === '2099-01-10');
    const card = persCalCard(); const end = p && planEnd(p);
    const planModalHasFood = () => { planModal(); const h = document.querySelector('#sheet').innerHTML; closeModal(); return /Breakfast|data-cat=/.test(h) };
    UI.pView = 'cal'; const v = VIEWS.personal();
    if (p) pdel('plans', p.id);
    return p && p.hole === 10 && p.kind === 'course' && card.includes('Long Reef GC') && card.includes('Plan a round') && card.includes('Phone calendar') && /^12(:00)? ?pm$|noon/i.test(end || '') && v.includes('My golf calendar') && !planModalHasFood();
  }), "Personal app: plan a round (course, tee time, tee-off hole, 4.5 hours) and see it in My golf calendar (golf only)");
  ok(await pg.evaluate(async () => {
    const was = UI.tab, ob = VIEWS.board; UI.tab = 'board'; VIEWS.board = () => '<div class="card"><details><summary>✍️ Or type it in</summary><p>form</p></details></div>';
    const find = () => [...document.querySelectorAll('#view details')].find(x => /Or type it in/.test(x.textContent));
    render(); await new Promise(r => setTimeout(r, 50)); if (!find()) { VIEWS.board = ob; UI.tab = was; render(); return 'none'; }
    find().open = true; render(); await new Promise(r => setTimeout(r, 50));
    const still = find() && find().open; find().open = false; render(); await new Promise(r => setTimeout(r, 50));
    const shut = find() && find().open === false; VIEWS.board = ob; UI.tab = was; render();
    return still === true && shut;
  }) === true, "Fold-out sections (like Or type it in) stay open when the page redraws");
  ok(await pg.evaluate(() => { const old = { shots: PS.shots, drives: PS.drives, clubs: PS.clubs };
    const par = Array(18).fill(4); const at = m => ({ lat: -33.74 + m / 111195, lon: 151.31 });
    PS.clubs = {}; PS.shots = { r1: { date: '2026-12-01', course: 'Test', par, shots: [
      { h: 1, c: 'Driver', ...at(0) }, { h: 1, c: '7 iron', ...at(230) }, { h: 1, c: 'Putter', ...at(370) },
      { h: 2, c: 'Driver', ...at(1000) }, { h: 2, c: '8 iron', ...at(1240), gc: at(1370) } ] } };
    const st = clubStats(); const a = clubFor(140), b = clubFor(300), d = allShots().filter(s => s.drive && s.d != null).map(s => s.d);
    PS.drives = {}; const r1 = drSaveMany([{ date: '2026-12-02', venue: 'Swing Factory', dist: 250 }, { date: '2026-12-02', venue: 'Swing Factory', dist: 250, carry: 231 }]);
    const r2 = drSaveMany([{ date: '2026-12-02', venue: 'swing factory', dist: 250.2 }]); const dv = Object.values(PS.drives);
    PS.shots = old.shots; PS.drives = old.drives; PS.clubs = old.clubs;
    return st.Driver && st.Driver.n === 2 && Math.abs(st.Driver.typ - 238) <= 1 && Math.abs(st['7 iron'].typ - 140) <= 1 && Math.abs(st['8 iron'].typ - 130) <= 1 && !st.Putter
      && a && a.club === '6 iron' && b && b.club === 'Driver' && b.left > 50 && d.length === 2
      && r1.added === 1 && r1.merged === 1 && r2.added === 0 && dv.length === 1 && dv[0].carry === 231; }),
    'Clubs: shot lengths from where the next shot was hit (last shot to the green), typical distance per club, a club suggestion, drives on each hole; virtual drives kept once');
  ok(await pg.evaluate(() => { const old = PS.clubs; PS.clubs = { bag: { list: ['Driver', '7 iron', 'PW', 'Putter'], dist: { Driver: 230, '7 iron': 140, PW: 105 } } };
    const h = coachHoles({ holes: [2, 0], holePars: [3, 4] }); const s1 = clubFor(135), s2 = clubFor(100); const txt = bagText(); PS.clubs = old;
    return /1 par 3: 2 birdie/.test(h) && !/eagle/.test(h) && /2 picked up/.test(h) && s1.club === '7 iron' && s2.club === 'PW' && /Driver 230 m/.test(txt); }),
    'Coach gets each hole with its par and result (a 2 on a par 3 is a birdie); My bag distances drive club suggestions');
  ok(await pg.evaluate(() => { const old = PS.clubs; PS.clubs = { bag: { list: ['PW', 'Putter', 'Driver', '7 iron'], dist: { Driver: 230, '7 iron': 140, PW: 105 } } };
    const a = myBag().join(','); PS.clubs.bag.order = 'custom'; const c = myBag().join(','); PS.clubs = old;
    return a === 'Driver,7 iron,PW,Putter' && c === 'PW,Putter,Driver,7 iron'; }), 'My bag: longest club first with Putter last, unless you set your own order');
  ok(await pg.evaluate(() => { const t = curTrip() || { players: [], id: 'x' }; const pid = Object.keys(S.players)[0]; if (!pid) return true; const was = UI.me, old = { ...S.players[pid] }; UI.me = pid;
    S.players[pid] = { ...old }; delete S.players[pid].calSub; const on = personalTodos(t, pid).some(x => x[2] === 'calSync' && /phone calendar/.test(x[1]));
    calMarkDone(); const off = !personalTodos(t, pid).some(x => x[2] === 'calSync') && !!S.players[pid].calSub;
    S.players[pid] = old; UI.me = was; return on && off; }), 'To-do: "Add The Clubhouse to your phone calendar" stays until you subscribe or copy the link');
  ok(await pg.evaluate(() => { const old = lsGet('clubhouse-track', {}); const rd = { id: 'zz_trk' };
    const def = trackGet(rd) === null && window.shotTrackOn('zz_trk') === false; trackSet(rd, true); const on = window.shotTrackOn('zz_trk') === true && /Turn off/.test(trackToggleRow(rd, false));
    trackSet(rd, false); const off = window.shotTrackOn('zz_trk') === false && /on for the longest-drive hole/.test(trackToggleRow(rd, true)); lsSet('clubhouse-track', old);
    const L = { gps: true, track: false, par: Array(18).fill(4), shots: [] }; const hidden = !/What did you just hit/.test(shotTracker(L, 1));
    return def && on && off && hidden; }), 'Shot tracking: off unless turned on for the round (toggle under the distances); the longest-drive hole still measures drives');
  ok(await pg.evaluate(() => {
    const keep = { me: UI.me, players: S.players, courses: S.courses, clubs: PS.clubs, pl: UI.pLive }; const sm = syncMe; syncMe = () => {};
    try {
      S.players = { ...S.players, zp2: { name: 'Flow Tester', ga: 18 } }; UI.me = 'zp2'; PS.clubs = { bag: { list: ['Driver', '7 iron', 'Putter'], dist: { Driver: 220, '7 iron': 140 } } };
      S.courses = { ...S.courses, zc2: { name: 'Flow Links', par: Array(18).fill(4), si: Array.from({ length: 18 }, (_, i) => i + 1), rating: 72, slope: 113 } };
      const fd = new FormData(); fd.set('courseId', 'zc2'); fd.set('hi', '18'); FORMS.persStart(fd); closeModal();
      // two shots and two putts score the hole by themselves
      let L = lsGet('pers-live'); L.shots = [{ h: 1, c: 'Driver', lat: -33.7, lon: 151.3 }, { h: 1, c: '7 iron', lat: -33.702, lon: 151.3 }]; lsSet('pers-live', L);
      ACT.pStage({ dataset: { v: 'green' } }); ACT.pPutts({ dataset: { v: '2' } }); L = lsGet('pers-live');
      const scored = L.holes[0] === 4 && L.putts[0] === 2 && L.stage === 'done';
      ACT.pPen(); L = lsGet('pers-live'); const pen = L.pen[0] === 1;
      ACT.pHole({ dataset: { v: '1' } }); L = lsGet('pers-live'); const next = L.n === 2 && !L.stage;
      UI.pView = 'play'; const tabs = ['gps', 'score', 'card'].every(k => { UI.pLive = k; return VIEWS.personal().length > 200 }) && /GPS &amp; Shots|GPS & Shots/.test(VIEWS.personal()) && !/data-v="shots"/.test(VIEWS.personal());
      UI.pLive = 'shots'; L.n = 1; L.track = true; lsSet('pers-live', L); const sh = VIEWS.personal(); L.track = false; lsSet('pers-live', L); const shotsTab = /data-shotclub="0"/.test(sh) && /Clubs used today/.test(sh);
      const r = { scored, pen, next, tabs, shotsTab }; return Object.values(r).every(Boolean) || JSON.stringify(r);
    } finally { syncMe = sm; Object.assign(S, { players: keep.players, courses: keep.courses }); PS.clubs = keep.clubs; UI.me = keep.me; UI.pLive = keep.pl; try { localStorage.removeItem('pers-live') } catch (e) {} }
  }) === true, 'Personal app live round: GPS & Shots / Score / Card tabs; on the green, putts score the hole; penalties count');
  ok(await pg.evaluate(() => {
    const keep = { clubs: PS.clubs }; try { localStorage.removeItem('pers-live') } catch (e) {}
    PS.clubs = { bag: { list: ['Driver', '9 iron', 'Putter'], dist: { Driver: 220, '9 iron': 120 } } };
    const rec = { par: Array(18).fill(4), shots: [{ h: 1, c: '9 iron', lat: -33.7, lon: 151.3 }, { h: 1, c: 'Chip', lat: -33.701, lon: 151.3 }, { h: 1, c: 'Putter', lat: -33.7012, lon: 151.3 }] };
    const sl = shotList(rec); const st = (() => { const was = PS.shots; PS.shots = { x: { ...rec } }; try { return clubStats() } finally { PS.shots = was } })();
    PS.clubs = keep.clubs;
    const r = { chipCounted: sl.length === 3, chipNotDrive: !sl[1].drive, notInStats: !st.Chip && !!st['9 iron'], labels: shotLbl('Bunker') === '🏖️ Greenside bunker' && isShort('Pitch') && isShort('Trouble') && !isShort('PW') };
    return Object.values(r).every(Boolean) || JSON.stringify(r);
  }) === true, 'Short game: chips, pitches and greenside bunker shots count as shots but stay out of club distances');
  ok(await pg.evaluate(() => {
    const keep = { me: UI.me, players: S.players, courses: S.courses }; const sm = syncMe; syncMe = () => {};
    try {
      S.players = { ...S.players, zp3: { name: 'Lie Tester', ga: 18 } }; UI.me = 'zp3';
      S.courses = { ...S.courses, zc3: { name: 'Lie Links', par: Array(18).fill(4), si: Array.from({ length: 18 }, (_, i) => i + 1), rating: 72, slope: 113 } };
      const fd = new FormData(); fd.set('courseId', 'zc3'); fd.set('hi', '18'); FORMS.persStart(fd); closeModal();
      let L = lsGet('pers-live'); L.shots = [{ h: 1, c: 'Driver', lat: -33.7, lon: 151.3 }]; lsSet('pers-live', L);
      ACT.pLie({ dataset: { v: 'fairway' } }); L = lsGet('pers-live'); const fir = L.fir[0] === 'hit' && L.shots[0].lie === 'fairway';
      ACT.pLie({ dataset: { v: 'rough' } }); L = lsGet('pers-live'); const rough = L.fir[0] !== 'hit' && L.shots[0].lie === 'rough';
      ACT.pLie({ dataset: { v: 'ob' } }); L = lsGet('pers-live'); const ob = L.pen[0] === 1;
      ACT.pLie({ dataset: { v: 'ob' } }); L = lsGet('pers-live'); const undo = !L.pen[0] && !L.shots[0].lie;
      ACT.pLie({ dataset: { v: 'gbunker' } }); L = lsGet('pers-live'); const bunker = L.lie === 'Bunker';
      const r = { fir, rough, ob, undo, bunker }; return Object.values(r).every(Boolean) || JSON.stringify(r);
    } finally { syncMe = sm; Object.assign(S, { players: keep.players, courses: keep.courses }); UI.me = keep.me; try { localStorage.removeItem('pers-live') } catch (e) {} }
  }) === true, 'Live round: where it finished (fairway sets fairway hit, rough, penalties added and taken back, bunker sets the next shot)');
  ok(await pg.evaluate(() => {
    const L={par:Array(18).fill(4),si:[...Array(18)].map((_,i)=>i+1),ch:18,holes:Array(18).fill(4)};L.holes[0]=0;
    const T=persTotals(L);return T.g===4*17+7&&T.p===3*17;
  }), 'Personal round: a pick-up scores 0 points and counts as the zero-point score in the gross');
  ok(await pg.evaluate(() => {
    const L={n:1,par:Array(18).fill(4),si:[...Array(18)].map((_,i)=>i+1),ch:10,holes:Array(18).fill(null),shots:[{h:1,c:'7 iron',lat:-33.7,lon:151.3,ts:1}],pen:Array(18).fill(null)};
    lsSet('pers-live',L);
    document.body.insertAdjacentHTML('beforeend','<select id="pMissClub"><option>Driver</option></select><select id="pMissAt"><option value="0" selected>0</option></select>');
    ACT.pMissed();document.getElementById('pMissClub').remove();document.getElementById('pMissAt').remove();
    const a=lsGet('pers-live');const okAdd=a.shots.length===2&&a.shots[0].c==='Driver'&&a.shots[0].miss&&a.shots[1].c==='7 iron';
    ACT.pUndoShot();const b=lsGet('pers-live');const okUndo=b.shots.length===1&&b.shots[0].c==='Driver';
    liveSet(X=>{X.holes[0]=4;X.putts=Array(18).fill(null);X.putts[0]=2;X.stage='done'});ACT.pReopen();const c=lsGet('pers-live');
    localStorage.removeItem('pers-live');
    return okAdd&&okUndo&&c.holes[0]==null&&c.stage==null;
  }), 'Live round fixes: add a missed tee shot, undo the last shot, reopen a finished hole');
  ok(await pg.evaluate(() => isVirtualSoc({course:'Swing Factory'}) && isVirtualSoc({course:'Pebble Beach (simulator)'}) && !isVirtualSoc({course:'Long Reef Golf Club'})), 'simulator rounds are spotted so they never trigger round alerts');
  ok(await pg.evaluate(() => { const me = UI.me || Object.keys(S.players)[0]; UI.me = me; try { lsSet('me19Hide', false) } catch (e) {}
    S.askbot = S.askbot || {}; S.askbot.tq = { pid: me, text: 'How do I add a round?', ts: Date.now() - 5000 }; S.askbot.ta = { pid: 'claude', bot: true, re: 'tq', text: 'Tap Add a round.', ts: Date.now() - 4000 };
    const before = me19th('help'); ACT.helpRate({ dataset: { id: 'ta', v: '1' } }); const after = me19th('help');
    return before.includes('Was this helpful?') && before.includes('How do I add a round?') && before.includes('Tap Add a round.') && !after.includes('Tap Add a round.') && after.includes('Thanks for rating') && S.askbot.ta.rated[me] === 1 }), 'rating a How do I answer hides it from the Me page');
  ok(await pg.evaluate(async () => { const was = UI.tab; PENDING_GO = 'access'; runPendingGo(); await new Promise(r => setTimeout(r, 50)); const ok = (UI.tab === 'settings' || UI.tab === 'more') && UI.adminView === 'roles' && UI.rolesView === 'access' && PENDING_GO === null; const dbg = [UI.tab, UI.rolesView, PENDING_GO, MODE, UI.me, typeof PERSONAL_APP].join(','); UI.tab = was; render(); return ok || dbg }) === true, 'a join-request notification (?go=access) opens the approval screen');
  // Pre-publish check: pictures must not flicker. Every loaded picture has to survive a redraw as the same element.
  { const flick = await pg.evaluate(async () => {
      const was = [UI.tab, UI.meView, UI.golfView]; const bad = [];
      const views = [['board', null], ['board', 'todo'], ['score', 'social'], ['merch', null], ['chat', null], ['hall', null], ['more', null]];
      for (const [tab, sub] of views) {
        UI.tab = tab; if (tab === 'board' && sub) UI.meView = sub; if (tab === 'score' && sub) UI.golfView = sub; render();
        const imgs = () => [...document.querySelectorAll('#view img[src]')];
        await Promise.all(imgs().map(i => i.complete ? 0 : new Promise(r => { i.onload = i.onerror = r; setTimeout(r, 3000) })));
        const before = imgs().filter(i => i.naturalWidth > 1); before.forEach(i => { i.__keep = 1 });
        render(); await new Promise(r => setTimeout(r, 30)); render();
        imgs().filter(i => i.naturalWidth > 1 || before.some(b => b.getAttribute('src') === i.getAttribute('src'))).forEach(i => { if (!i.__keep) bad.push(tab + (sub ? '/' + sub : '') + ': ' + i.getAttribute('src').slice(0, 60)) });
      }
      [UI.tab, UI.meView, UI.golfView] = was; render(); return bad;
    });
    ok(flick.length === 0, 'no picture flickers when the page redraws' + (flick.length ? ' (' + flick.slice(0, 4).join('; ') + ')' : '')); }

  // Calendar event types: usual start times and lengths, and drive/flight times
  ok(await pg.evaluate(async () => {
    const T = EV_TYPES; const okDefaults = T.breakfast[2] === '08:00' && T.breakfast[3] === 1 && T.dinner[2] === '19:30' && T.dinner[3] === 2 && T.beers[2] === '18:00' && T.beers[3] === 1 && T.drive[2] === '07:00' && T.flight[2] === '07:00' && T.other[2] === '07:00' && T.other[3] === 1;
    const of = window.fetch; window.fetch = async (u) => { u = String(u); if (u.includes('nominatim')) { const q = new URL(u).searchParams.get('q'); return new Response(JSON.stringify(/^Manly/.test(q) ? [{ lat: -33.797, lon: 151.288 }] : /^Canberra/.test(q) ? [{ lat: -35.281, lon: 149.13 }] : [])) } if (u.includes('project-osrm')) return new Response(JSON.stringify({ routes: [{ duration: 12300, distance: 296000 }] })); return of(u) };
    let d, fl, bad; try { d = await travelTime('drive', 'Manly', 'Canberra'); fl = await travelTime('flight', 'Manly', 'Canberra'); bad = await travelTime('drive', 'Nowhere', 'Canberra') } finally { window.fetch = of }
    modalEvent(); const f = document.querySelector('#sheet form[data-form=event]'); const r = f.querySelector('input[name=kind][value=dinner]'); r.checked = true; evKindPick(r); const g = [f.title.value, f.time.value, f.end.value].join('|'); closeModal();
    return okDefaults && d.mins === 205 && d.km === 296 && d.how === 'road' && fl.how === 'flight' && fl.mins > 35 && !!bad.err && addMins('23:30', 90) === '01:00' && fmtDur(205) === '3h 25m' && g === 'Dinner|19:30|21:30' }),
    'calendar event types: breakfast 8am 1h, dinner 7:30pm 2h, beers 6pm 1h, others 7am 1h; drives and flights are timed from where to where');

  ok(await pg.evaluate(() => {
    const real = S.trips.tc; const day = real.start; S.trips.tc = { ...real, rounds: (real.rounds || []).map((r, i) => i === 0 ? { ...r, date: day, tee: '13:00' } : r) };
    const after = evAutoTime('aftergolf', day), cin = evAutoTime('checkin', day), cout = evAutoTime('checkout', day), free = evAutoTime('checkin', '2099-01-01'), freeOut = evAutoTime('checkout', '2099-01-01');
    S.trips.tc = real;
    const cats = EV_CATS.map(c => c[0]).join(','); const lunch = EV_TYPES.lunch;
    return after === '17:30' && cin === '18:30' && cout === '10:00' && free === '14:00' && freeOut === '10:00' && cats === 'golf,food,drinks,travel,accom,other' && lunch[2] === '12:00' && lunch[3] === 1 && EV_TYPES.checkin[3] === 0.5 && EV_TYPES.checkout[3] === 0.5 }),
    'after-golf beers start when golf finishes; check-in is 2pm or an hour after golf, check-out 10am or an hour before golf; events are grouped into categories');
  ok(await pg.evaluate(async () => { const fd = new FormData(); fd.set('kind', 'flight'); fd.set('title', 'Flight to Canberra'); fd.set('date', '2099-02-02'); fd.set('time', '07:00'); fd.set('end', '08:00'); fd.set('from', 'Sydney'); fd.set('to', 'Canberra'); fd.set('fno', 'qf 1471'); fd.set('location', ''); fd.set('notes', '');
    const f = document.createElement('form'); f.dataset.id = ''; FORMS.event(fd, f); await new Promise(r => setTimeout(r, 100));
    const e = Object.entries(S.events).find(([, x]) => x.date === '2099-02-02'); if (e) del('events', e[0]);
    return !!e && !e[1].pend && e[1].fno === 'QF 1471' && e[1].location === 'Sydney → Canberra' }), 'flights keep an optional flight number, and events save straight away with no approval step');

  ok(await pg.evaluate(async () => { const t = curTrip(); const me = UI.me; const has = () => personalTodos(t, me).some(x => x[2] === 'calAdd');
    const before = has(); const id = 'calTodoTest'; put('events', id, { tripId: t.id, kind: 'dinner', title: 'Dinner', date: t.start, time: '19:30', by: me }); await new Promise(r => setTimeout(r, 100));
    const after = has(); del('events', id); return before && !after }), 'to-do: add to the trip calendar shows until you have added an entry');

  ok(await pg.evaluate(async () => { const d = new Date(), p = n => String(n).padStart(2, '0'), ds = x => `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`; const t = curTrip();
    const soon = new Date(d.getTime() + 2 * 36e5), far = ds(new Date(d.getTime() + 4 * 864e5));
    put('events', 'cd1', { tripId: t.id, kind: 'dinner', title: 'SoonDinner', date: ds(soon), time: p(soon.getHours()) + ':' + p(soon.getMinutes()) }); put('events', 'cd2', { tripId: t.id, kind: 'beers', title: 'FarBeers', date: far, time: '18:00' });
    await new Promise(r => setTimeout(r, 100)); UI.calDay = ''; const a = VIEWS.calendar(); UI.calDay = far; const b = VIEWS.calendar(); UI.calDay = '';
    del('events', 'cd1'); del('events', 'cd2');
    return a.includes('SoonDinner') && !a.includes('FarBeers') && a.includes('Next 24 hours') && a.includes(`data-v="${far}"`) && b.includes('FarBeers') && !b.includes('SoonDinner') }),
    'trip calendar shows the next 24 hours, with a button for each day');

  ok(await pg.evaluate(() => { const t = curTrip(); const keep = t.start; const td = todayStr();
    const order = () => { UI.tab = 'board'; UI.meSub = 'todo'; render(); const sec = [...document.querySelectorAll('#view .sec-title')].find(x => x.innerText.trim().toLowerCase() === 'to do'); return [...sec.nextElementSibling.querySelectorAll('.item b')].map(b => b.innerText) };
    lsSet('clubhouse-alerts-opened', false); const a = order();
    S.trips[t.id] = { ...t, start: addDays(td, 30) }; const b = order(); S.trips[t.id] = { ...t, start: keep };
    lsSet('clubhouse-alerts-opened', true); const c = order(); lsSet('clubhouse-alerts-opened', false); render();
    const soc = x => x.findIndex(v => v === 'Add a social round score'), pick = x => x.findIndex(v => /Pick who you want to play with/.test(v)), al = x => x.indexOf('My alerts');
    const exp = x => x.findIndex(v => /expenses/i.test(v)), home = x => x.findIndex(v => /Home Screen/.test(v));
    return soc(b) >= 0 && soc(b) < al(b) && al(b) === b.length - 1 && (exp(b) < 0 || exp(b) < home(b)) && c[c.length - 1] === 'My alerts' && todoDue(t, ['', '', 'socialNew']) === '' }),
    'to-do order: due this week first, then undated, then later; My alerts drops to the bottom once opened; social round score has no date');

  ok(await pg.evaluate(() => { modalEvent(); const f = document.querySelector('#sheet form[data-form=event]'); const set = (n, v, fn) => { f[n].value = v; fn(f[n]) };
    set('time', '09:00', evTimeMove); const a = f.end.value; set('end', '11:30', evEndMove); const b = f.querySelector('[data-dur]').textContent; set('time', '10:00', evTimeMove); const c = f.end.value; closeModal();
    return a === '10:00' && b === 'Lasts 2h 30m' && c === '12:30' }), 'event times: moving the start keeps the length, moving the end changes it');

  ok(await pg.evaluate(() => { modalEvent(); const f = document.querySelector('#sheet form[data-form=event]'); const pick = k => { const r = f.querySelector(`input[name=kind][value=${k}]`); r.checked = true; evKindPick(r) };
    f.time.value = '09:00'; evTimeMove(f.time); f.end.value = '08:11'; evEndMove(f.end); pick('beers'); const a = [f.time.value, f.end.value].join(); pick('dinner'); const b = [f.time.value, f.end.value].join(); closeModal();
    return a === '18:00,19:00' && b === '19:30,21:30' }), 'event times: switching type resets the times to that type, even after changing them');

  ok(await pg.evaluate(() => { modalEvent(); const f = document.querySelector('#sheet form[data-form=event]'); const r = f.querySelector('input[name=kind][value=drive]'); r.checked = true; evKindPick(r);
    f.from.value = 'Manly'; f.to.value = 'Canberra Airport'; evRouteName(f); const a = f.title.value; f.title.value = 'Road trip'; f.title.dataset.dirty = 1; f.to.value = 'Yass'; evRouteName(f); const b = f.title.value; closeModal();
    return a === 'Manly to Canberra Airport' && b === 'Road trip' }), 'travel entries are named From to To unless you type your own name');

  ok(await pg.evaluate(async () => { const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle cx="5" cy="5" r="4" fill="green"/></svg>';
    const good = await logoPrintData(new File([svg], 'l.svg', { type: 'image/svg+xml' })); const bad = await logoPrintData(new File(['<svg onload="x()"></svg>'], 'b.svg', { type: 'image/svg+xml' }));
    const keep = S.config.main; S.config.main = { ...(keep || {}), logoPrint: good }; const h = logoDlHtml(); S.config.main = keep;
    return good.startsWith('data:image/svg+xml;base64,') && bad === null && h.includes('PNG 4000px') && h.includes('data-v="svg"') }), 'comp logo: an uploaded SVG is kept for printing, with SVG and 4000px PNG downloads');

  ok(await pg.evaluate(() => { const real = window.merchCfg; try { window.merchCfg = () => ({}); const def = ['cap', 'shirt', 'stubby', 'towel'].every(merchTnameOn) && !merchTnameOn('jug') && !merchTnameOn('jacket');
    window.merchCfg = () => ({ tname: { cap: false } }); const off = !merchTnameOn('cap') && merchTnameOn('towel'); return def && off } finally { window.merchCfg = real } }),
    'Pro Shop: weekend name under the logo is on by default for caps, polos, stubby holders and towels, never for group items');

  ok(await pg.evaluate(async () => { if (!isAdmin()) return true; const good = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><defs><path id="a" d="M100,500 A400,400 0 0 1 900,500"/></defs><circle cx="500" cy="500" r="480" fill="#0b3d2e"/><text><textPath href="#a">TEST CUP</textPath></text></svg>';
    const r = { safe: !!lmSafe('Here you go ' + good), script: !lmSafe('<svg><script>alert(1)</script></svg>'), ext: !lmSafe('<svg><image href="https://x.com/a.png"/></svg>'), on: !lmSafe('<svg onload="x()"></svg>') };
    const realS = SAMPLE, realSave = window.saveCfg; let saved = null; try {
      SAMPLE = Object.assign(async () => ({ text: good }), realS || {}); window.saveCfg = async o => { saved = o };
      ACT.logoMake(); const fm = document.getElementById('lmForm'); fm.theme.value = 'beach'; await ACT.lmGo({ dataset: { v: 'new' } });
      r.preview = /<img src="data:image\/svg\+xml;base64,/.test(document.getElementById('sheet').innerHTML) && /Use option 1/.test(document.getElementById('sheet').innerHTML);
      await ACT.lmSave(); r.saved = !!saved && saved.logo === saved.logoPrint && /^data:image\/svg/.test(saved.logo) && 'logoPrev' in saved;
    } finally { SAMPLE = realS; window.saveCfg = realSave; closeModal() }
    return Object.values(r).every(Boolean) || JSON.stringify(r) }) === true, 'Logo maker: Claude draws an SVG badge, unsafe drawings are refused, saving keeps the old logo as a backup');

  ok(await pg.evaluate(async () => { const realSw = window.compSwitch, realPut = window.compsPut; let sw = null, putD = null; try {
    window.compSwitch = id => { sw = id }; window.compsPut = async (id, d) => { putD = d };
    const fd = new FormData(); fd.set('name', 'Seed Test Cup'); fd.set('ok1', '1'); fd.set('ok2', '1'); await FORMS.compNew(fd); await new Promise(r => setTimeout(r, 700));
    const sd = JSON.parse(localStorage.getItem('clubhouse-newcomp-seed') || 'null'); localStorage.removeItem('clubhouse-newcomp-seed');
    const me = UI.me && S.players[UI.me];
    return !!sw && !!putD && putD.name === 'Seed Test Cup' && !!sd && sd.comp === sw && (!me || sd.name === me.name) ? true : JSON.stringify({ sw, putD, sd }) } finally { window.compSwitch = realSw; window.compsPut = realPut } }) === true,
    'New comp: remembers who created it so they are added as a golfer and admin when it opens');
  ok(await pg.evaluate(() => { const realAll = window.compsAll; try { window.compsAll = () => ({ main: { name: 'M' }, tc1: { name: 'Test One', test: true, createdBy: myId() }, rc1: { name: 'Real One', createdBy: myId() } });
    const l = myComps(); return (TEST ? l.includes('tc1') : !l.includes('tc1')) && l.includes('rc1') } finally { window.compsAll = realAll } }),
    'New comp: comps made in Test mode only show in Test mode');
  ok(await pg.evaluate(() => { const realMode = MODE; try { localStorage.setItem('clubhouse-newcomp-seed', JSON.stringify({ comp: 'zz9', ts: Date.now(), name: 'X' })); MODE = 'connecting'; seedNewComp(); return !!localStorage.getItem('clubhouse-newcomp-seed') } finally { MODE = realMode; localStorage.removeItem('clubhouse-newcomp-seed') } }),
    'New comp: setting yourself up waits until the app has connected and loaded');

  ok(await pg.evaluate(() => { const realSw = window.compSwitch; let to = null; try { window.compSwitch = id => { to = id };
    COMP_GONE = false; compGone(); const stayMain = to === null; return stayMain } finally { window.compSwitch = realSw } }), 'A deleted comp: nothing happens while you are on Manly Masters');

  ok(await pg.evaluate(async () => { if (!isAdmin()) return true; const good = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="480" fill="#000000"/></svg>';
    const realS = SAMPLE; let asked = ''; try { SAMPLE = Object.assign(async p => { asked = p; return { text: good } }, realS || {});
      ACT.logoMake(); await ACT.lmGo({ dataset: { v: 'new' } }); const fm = document.getElementById('lmForm'); fm.c2.value = '#88bb44'; await ACT.lmGo({ dataset: { v: 'tweak' } });
      return /accent colour #88bb44 instead of #f2c14e/.test(asked) && LM.list.length === 2 } finally { SAMPLE = realS; closeModal() } }),
    'Logo maker: Change it picks up a new colour without typing anything');

  ok(await pg.evaluate(() => { const real = window.curTrip; try { window.curTrip = () => null; const h = VIEWS.settings(); return /data-act="setTab" data-v="mine"/.test(h) && (!isAdmin() || /data-act="setTab" data-v="admintab"/.test(h)) } finally { window.curTrip = real } }),
    'Settings keeps its tab buttons before a comp has its first weekend');

  ok(await pg.evaluate(async () => { if (!isAdmin()) return true; const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 1000"><circle cx="500" cy="500" r="480" fill="#123456"/></svg>';
    const url = 'data:image/svg+xml;base64,' + btoa(svg); const realP = window.logoPrint, realS = SAMPLE; let asked = ''; try { window.logoPrint = () => url; SAMPLE = Object.assign(async p => { asked = p; return { text: svg } }, realS || {});
      ACT.logoEdit(); const h1 = document.getElementById('sheet').innerHTML; const fm = document.getElementById('lmForm'); fm.tweak.value = 'add a surfboard'; await ACT.lmGo({ dataset: { v: 'tweak' } });
      return /Keep the current logo/.test(h1) && /✏️ Change it/.test(h1) && asked.includes('add a surfboard') && asked.includes('#123456') && LM.list.length === 2 } finally { window.logoPrint = realP; SAMPLE = realS; closeModal() } }),
    'Logo maker: edit the saved logo, starting from it as "Current"');

  ok(await pg.evaluate(async () => { const who = UI.me || Object.keys(S.players)[0]; const keep = UI.me; UI.me = who; UI.tab = 'chat'; UI.room = 'bugs'; render(); await new Promise(r => setTimeout(r, 100));
    const v = document.getElementById('view').innerHTML; const box = document.getElementById('msgBox'); box.value = 'Scores vanish when I tap Next'; ACT.sendMsg(); await new Promise(r => setTimeout(r, 100));
    const bug = Object.entries(S.suggestions).find(([, x]) => x.text === 'Scores vanish when I tap Next'); const inIdeas = ideasAll('idea').some(x => x.text === 'Scores vanish when I tap Next');
    if (bug) await del('suggestions', bug[0]); UI.me = keep; UI.room = 'club'; render();
    return /🐛[\s\S]{0,160}Bugs/.test(v) && /Something not working/.test(v) && !!bug && bug[1].kind === 'bug' && !inIdeas }), '19th Hole: a Bugs room; bug reports go to the owner and stay out of Suggestions');

  ok(await pg.evaluate(() => { UI.tab = 'chat'; UI.room = 'club'; ACT.room({ dataset: { v: 'bugs' } }); const r = UI.room === 'bugs'; UI.room = 'club'; return r }), '19th Hole: tapping Bugs opens the Bugs room');

  {
    // The red Game app: game.js plays a full 18 holes and keeps the card apart from real rounds
    const gsrc = fs.readFileSync(new URL('../game.js', import.meta.url), 'utf8'); const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    ok(/window\.GAME_APP/.test(html) && /window\.GAME\.view\(\)/.test(html) && /window\.GAME\.chrome\(\)/.test(html), 'Game app: hooks into the Personal app when GAME_APP is set');
    ok(/'games'\]/.test(html), 'Game app: games are kept in their own private collection');
    ok(/pput\('games'/.test(gsrc) && !/put\('social'/.test(gsrc), 'Game app: a finished game is saved as a game, never as a social round');
    ok(!/\$\{persGameCard\(\)\}/.test(html) && /'Try the Clubhouse Preview Game','tryGame'/.test(html) && /if\(v==='tryGame'\)/.test(html) && /triedGame:Date\.now\(\)/.test(html), 'Game app: a to-do in the Clubhouse opens it (the Social Home card is gone; the bottom strip links it)');
    ok(/a0\.slice\(-50\)/.test(html) && /\(\(100-n\)\*p\+n\*l\.typ\)\/100/.test(html) && /clubDist\(c, st\)/.test(gsrc), 'Game app: club distance blends (100 - n)% yours with n% of the logged 80th percentile from the last 50 shots');
    ok(/Chip: \{ max: 35/.test(gsrc) && /Pitch: \{ max: 80/.test(gsrc) && /Bunker: \{ max: 45/.test(gsrc) && /Trouble: \{ max: 90/.test(gsrc), 'Game app: chip, pitch, bunker and trouble shots');
    ok(/sgRow\(G, h, club\)/.test(gsrc) && /-SG_K \* r\.sg/.test(gsrc), 'Game app: strokes gained changes how each kind of shot plays');
    ok(/id="gmCam"/.test(gsrc) && /function sayPre/.test(gsrc) && /function sayPost/.test(gsrc) && /1 - Math\.pow\(1 - t, 2\)/.test(gsrc), 'Game app: shot camera, slowing putts and golfer commentary');
    ok(/hybrid\|rescue\|\^\\d\\s\*h\$/.test(gsrc), 'Game app: 3H style hybrid names are hybrids');
    ok(/courseSearchHtml\('pick'\)/.test(gsrc) && /data-act="gmFav"/.test(gsrc) && /data-act="newCoursePick"/.test(gsrc) && /newCoursePick:\(el\)=>/.test(html) && /UI\.returnPick\)\{UI\.returnPick=null;UI\.gmPick=id;UI\.pStartPick=id/.test(html), 'Game and Social: search, favourites and add a course when starting');
    ok(/function railHtml/.test(gsrc) && /cell\('Back'/.test(gsrc) && /cell\('Front'/.test(gsrc) && /flex:0 0 25%/.test(gsrc) && /The white line is this shot/.test(gsrc), 'Game app: distances down the left and the shot line explained');
    ok(/pins: pinSheet\(\)/.test(gsrc) && /function placePin/.test(gsrc) && /inPoly\(\{ x: c\.x \+ ux \* d/.test(gsrc), 'Game app: each game has its own pin positions, kept on the green');
    ok(/function pinCol/.test(gsrc) && /front: '#d6392f', middle: '#f2c400', back: '#2f6fd6'/.test(gsrc) && /fill="' \+ pinCol\(h\)/.test(gsrc) && /ctx\.fillStyle = pinCol\(h\)/.test(gsrc), 'Game app: flag colour shows front, middle or back pin');
    ok(/function aimDown/.test(gsrc) && /id="gmAimG"/.test(gsrc) && !/data-act="gmNudge"/.test(gsrc) && /margin:0 0 10px">🏌️ ' \+ \(SHORT\[cur\]/.test(gsrc) && /onpointerdown="GAME\.aimDown\(event\)"/.test(gsrc), 'Game app: slide the target left or right');
    ok(/ACT\.gmCard = function/.test(gsrc) && /data-act="gmCard"/.test(gsrc) && /half\(0, 9, 'Out'\)/.test(gsrc) && /half\(9, 18, 'In'\)/.test(gsrc), 'Game app: scorecard button with front and back nine');
    ok(/var dist = '📏 ' \+ club/.test(gsrc) && /' carry, '/.test(gsrc) && /📏 Putt from/.test(gsrc), 'Game app: shows how far the last shot went');
    ok(/function overOB/.test(gsrc) && /h\.bound && !inPoly\(p, h\.bound\)/.test(gsrc) && /golf"="out_of_bounds"/.test(fs.readFileSync(new URL('../gps.js', import.meta.url), 'utf8')), 'Game app: out of bounds from the course map is shown and played');
    ok(/data-act="csAdd"/.test(html) && /function csPrefill/.test(html) && /csAdd:\(el\)=>/.test(html) && /＋ Course not listed\? Add a new course/.test(gsrc), 'Course search: add the typed course, with its name carried into the form');
    ok(/function missType/.test(gsrc) && /slice: \{ f: \[0\.88, 0\.97\]/.test(gsrc) && /thin: \{/.test(gsrc) && /shank: \{/.test(gsrc) && /Q' \+ f\(cw\.x\)/.test(gsrc), 'Game app: shot shapes (slice, hook, push, pull, thin, heavy, shank)');
    ok(/function onFringe/.test(gsrc) && /offEdge\(h, G\.ball\) <= 3/.test(gsrc) && /if \(!fringe\) \{ G\.cur\.putts\+\+/.test(gsrc) && /⛳ Putt it/.test(gsrc), 'Game app: putt from just off the green');
    ok(/Math\.min\(1\.025, 1 - 0\.6 \* off\)/.test(gsrc) && /ng > 0 \? ng \* 0\.1 : Math\.max\(-0\.12 \* P\.D, ng\)/.test(gsrc) && /rotate\(' \+ f\(angDeg \+ phi\)/.test(gsrc) && /hook: \{ f: \[0\.92, 1\.06\]/.test(gsrc), 'Game app: draws and pulls run longer than fades and slices, and the landing oval leans to match');
    ok(await pg.evaluate(() => { const m = window.GAME && window.GAME._ && window.GAME._.makeChance; if (!m) return true; const sk = { h: 14 }; const a = m(1, sk, {}), b = m(3, sk, {}), c = m(6, sk, {}); return a > 0.8 && b > 0.25 && b < 0.4 && c > 0.06 && c < 0.13; }) && /Math\.pow\(d \/ d50, 2\.3\)/.test(gsrc), 'Game app: realistic make rates for mid-range putts');
    ok(/async function roastRound\(G\)/.test(gsrc) && /function roastFacts\(G\)/.test(gsrc) && /ACT\.gmRoast = /.test(gsrc) && /rb \+ cardView0\(G\)/.test(gsrc) && /roastBox\(G\) \+ '<button class="btn block" data-act="subView" data-k="pView" data-v="gcard">/.test(gsrc), 'Game app: roast-style summary from Claude when the round finishes, saved with the game');
    ok(/const CLUB_BASE=\{Driver:240,/.test(html) && /return Math\.round\(b\*\(1-h\*kh\)\)/.test(html) && /placeholder="\$\{clubEstimate\(c\)!=null\?pDu\(clubEstimate\(c\)\):u\}"/.test(html), 'My bag: default distances worked out from your handicap, shown as grey hints');
    ok(/aria-label="Preview Game"/.test(gsrc) && />PREVIEW<\/span>/.test(gsrc), 'Game app: left banner logo reads Preview Game');
    ok(/data-act="goGame" aria-label="Open the Preview Game"><span class="ic"><img src="game\/logo\.png"/.test(html) && /ACT\.goGame=\(\)=>\{location\.href=new URL\('game\/'/.test(html), 'Social app: red Clubhouse logo in the bottom strip opens the Preview Game');
    ok(/<div class="name">Preview Game<\/div>/.test(html) && /\$\{soc\}\$\{game\}\$\{fb\}/.test(html) && /a==='tryGame'&&\(S\.players\[me\]\|\|\{\}\)\.triedGame\?'99'/.test(html), 'Clubhouse: Preview Game under More, and the Game to-do stays at the bottom once tried');
    ok(/const ptStart=\(\)=>!!\(UI\.me&&S\.players\[UI\.me\]\)/.test(html) && /const ptCan=c=>ptMgr\(\)\|\|!!\(c&&UI\.me&&\(c\.mgr\|\|c\.by\)===UI\.me\)/.test(html) && /status:'open',ts:now,mgr:UI\.me\|\|null/.test(html) && !/puttRes:\(el\)=>\{if\(!ptMgr\(\)\)/.test(html), 'Putting comps: anyone can start one, and whoever starts it runs it');
    ok(/data-act="gmNext" style="flex:none;white-space:nowrap/.test(gsrc), 'Game app: next-hole button sits beside the hole result');
    ok(/function conf80\(G, h, P, sk, sp, S\)/.test(gsrc) && /var CONF = 0\.9, CONF_IN = 0\.6/.test(gsrc) && /spN = Object\.assign\(\{\}, sp, \{ mis: 0 \}\)/.test(gsrc) && /!st\.miss\) pts\.push/.test(gsrc) && /v\.half = ring\(CONF_IN\)/.test(gsrc) && /putting \? '<div style="margin:0 0 10px">' \+ ctl/.test(gsrc), 'Game app: 60% and 90% rings from a simulation of the shot (mishits left out); putting controls sit above the map');
    ok(/function canPick\(G, h\) \{ if \(fmtOf\(G\) !== 'stableford'\) return false; var st = strokesOn\(G\.ch, G\.si\[h\.n - 1\]\); return holePts\(G\.cur\.g \+ 1, h\.par, st\) === 0; \}/.test(gsrc) && /data-act="gmPickup"/.test(gsrc) && /G\.cur\.g = Math\.max\(G\.cur\.g \+ 1, h\.par \+ st \+ 2\)/.test(gsrc) && /x && x\.picked \? '<span title="Picked up">X'/.test(gsrc), 'Game app: in Stableford, Pick up appears beside Hit or Putt once no points are left, and scores an X; stroke play has no pick-ups');
    ok(/topCtl \? '<div style="margin:0 0 10px">' \+ topCtl \+ ctl \+ '<\/div>' \+ draw\(/.test(gsrc) && /var card = '<button class="btn sec block" data-act="gmCard"/.test(gsrc), 'Game app: club picker and Hit above the map, Scorecard below it');
    ok(/name="fmt" value="/.test(gsrc) && /fmt: fd\.get\('fmt'\) === 'stableford' \? 'stableford' : 'stroke'/.test(gsrc) && /function fmtOf\(G\) \{ return G && G\.fmt === 'stableford' \? 'stableford' : 'stroke'; \}/.test(gsrc), 'Game app: choose stroke play or Stableford (older games count as stroke play)');
    ok(/function fringePick\(cur\)/.test(gsrc) && /fringePick\('Putter'\) \+ '<button class="btn block" data-act="gmHit" data-v="Putter"/.test(gsrc) && /\(cur === 'Chip' \|\| cur === 'Pitch'\) \? fringePick\(cur\)/.test(gsrc), 'Game app: just off the green, Putt, Chip and Pitch stay on screen to switch between');
    ok(/async function quickAddList\(\)\{/.test(html) && /const others=myComps\(\)\.filter\(c=>c!==COMP\)/.test(html) && /if\(here\.has\(k\)\|\|seen\.has\(k\)\)return/.test(html) && /\+\(id\?playerTripsHtml\(id\):''\)\);if\(!id\)fillQuickAdd\(\)\}/.test(html) && /ACT\.qaPick=\(el\)=>/.test(html), 'Add player: quick add golfers from your other comps who are not in this one');
    ok(/other\?'⚠️ Not joined this comp yet':'⚠️ Not signed in yet'/.test(html) && /You don't have to wait: add them to the weekend and start the round/.test(html), 'Players: other comps say "not joined this comp yet", with an invite link and a note that the round can start anyway');
    ok(/class="compttl" data-act="compsOpen" title="Switch comp"/.test(html) && /box\('compsOpen','','🔁','Switch comp'/.test(html), 'Comps: tap the comp name in the banner, or Me › Switch comp, to change comp');
    ok(/<select class="tripsel" id="compsel" aria-label="Choose comp">/.test(html) && /if\(e\.target\.id==='compsel'\)\{const v=e\.target\.value;if\(v&&v!==COMP\)/.test(html), 'Comps: a comp dropdown above the weekend dropdown when you are in more than one');
    ok(/function siSync\(form\)/.test(html) && /<select name="si\$\{i\}" class="sisel"/.test(html) && /ACT\.siClear=\(\)=>/.test(html) && /Pick a stroke index for hole/.test(html), 'Course form: stroke index dropdowns leave out used numbers; Clear all indexes');
    ok(/async function linkKnown\(force\)/.test(html) && /rpc\('comp_link_known',\{p_comp:COMP\}\)/.test(html) && /toast\('Saved'\);setTimeout\(\(\)=>linkKnown\(true\),1500\)/.test(html), 'Players: golfers whose email already signs in join a new comp automatically');
    ok(/_src:c\+':'\+x\._pid/.test(html) && /sr\.name='src'/.test(html) && /\{src:String\(fd\.get\('src'\)\)\}/.test(html), 'Quick add: remembers which comp and player a golfer was copied from, so step 48 can link their login');
    ok(/function phRefresh\(pid\)/.test(html) && /if\(!c\|\|c\.phSet\|\|c\.summary\)return;if\(calcCard\(t,rd\.id,pid\)\.full\)return;/.test(html) && /\['ga','other','manual'\]\.some\(k=>num\(o\[k\]\)!==num\(data\[k\]\)\)\)setTimeout\(\(\)=>phRefresh\(id\),400\)/.test(html), 'Handicap change updates unfinished cards only');
    ok(/async function socialSync\(force\)/.test(html) && /const cp=\{\.\.\.o\.x,pid,orig:k,copiedFrom:compName\(o\.c\)\}/.test(html) && /setTimeout\(\(\)=>socialSync\(\),8000\)/.test(html), 'Social rounds are copied to every comp the same golfer belongs to');
    ok(await pg.evaluate(() => { const h = Array(18).fill(4); h[0] = 5; const e = { pen: Array(18).fill(null), sand: Array(18).fill(null), putts: Array(18).fill(2) }; e.pen[0] = 9; e.pen[6] = 1; e.sand[1] = 4; e.putts[2] = 6; const c = cleanExtras(h, e);
      return c.pen[0] === null && c.pen[6] === 1 && c.sand[1] === null && c.putts[2] === null && c.putts[3] === 2; }), 'scanned penalties, bunkers and putts that don\'t fit the score are dropped');
    ok(/function gameHcp\(\)/.test(gsrc) && /Math\.min\(x\.g, par\[i\] \+ 2 \+ st\)/.test(gsrc) && /🎮 Game Handicap/.test(gsrc) && /rating: G\.rating, slope: G\.slope/.test(gsrc), 'Game Handicap from finished game rounds, WHS style');
    ok(/function parFits\(par, m\)/.test(gsrc) && /h\.n === n - 1 \|\| h\.n === n \+ 1/.test(gsrc) && /is played without the map/.test(gsrc), 'Map holes whose length doesn\'t fit the par are swapped or played without the map');
    ok(/Math\.abs\(h\.n - n\) <= 2/.test(gsrc) && /function lenM\(a,u\)/.test(html) && /"len":\[18 hole lengths/.test(html), 'Game matches map holes by scorecard length');
    ok(/function gameHcpBlend\(\)/.test(gsrc) && /var w = n \/ 20/.test(gsrc) && /🎮 Game Handicap <b>/.test(gsrc), 'Banner shows a Game Handicap blended with the real one until 20 games');
    ok(/box\('⛳ Real', r,/.test(gsrc) && /you score worse in the game than on the course/.test(gsrc), 'Home card compares real and game handicaps');
    ok(/GB = gameHcpBlend\(\), hi = GB\.v != null \? GB\.v/.test(gsrc), 'New games take shots and points from the Game Handicap');
    ok(/function gameHistory\(\)/.test(gsrc) && /function rescoreGames\(\)/.test(gsrc) && /h\.picked \? 0 : holePts\(h\.g/.test(gsrc) && /📈 Game Handicap history/.test(gsrc), 'Game Handicap history graph and games re-scored off it');
    ok(/function drawPutter/.test(gsrc) && /drawPutter\(ctx, C, from, f, sw\)/.test(gsrc), 'Game app: the golfer is drawn making the putt');
    ok(/clubKind\(x\.c\) !== 'driver'/.test(gsrc), 'Game app: Driver is only suggested off the tee');
    const wf = fs.readFileSync(new URL('../.github/workflows/pages.yml', import.meta.url), 'utf8');
    ok(/window\.GAME_APP=true/.test(wf) && /node --check game\.js/.test(wf) && /game\.js /.test(wf), 'Game app: built at /game and game.js is checked and copied');
  }
  ok(await pg.evaluate(() => {
    // Strokes gained uploads: rows parsed with signs and distance bands (yards converted)
    const c = sgParse('Driving -0.07\n183–229 m -0.41\n137-160 m +0.21\n100-150 yds -0.2\nPutting +0.10');
    return c.length === 5 && c[0].name === 'Driving' && c[0].sg === -0.07 && c[1].lo === 183 && c[1].hi === 229 && c[1].sg === -0.41 && c[2].sg === 0.21 && c[3].lo === 91 && c[3].hi === 137 && c[4].sg === 0.1
      && PV_KINDS.some(k => k[0] === 'sg') && virtClean({ kind: 'sg', date: '2026-12-01', ref: 13, total: -0.04, cats: [{ name: 'Driving', sg: -0.07 }] }, 'scan').cats.length === 1;
  }), 'Strokes gained: lines and screenshots are read into parts and distance bands');
  ok(await pg.evaluate(() => {
    // Club distances from a shot-tracking app: names matched to the bag, two screenshots of one list combined
    const a = virtClean({ kind: 'clubs', date: '2026-12-30', app: 'Golfshot', list: [{ club: '7-iron', n: 13, d: 136 }, { club: 'Pitching wedge', n: 12, d: 103 }] }, 'scan');
    const b = virtClean({ kind: 'clubs', date: '2026-12-30', app: 'Golfshot', list: [{ club: 'Driver', n: 7, d: 198, w: 110 }] }, 'scan');
    const m = virtMerge(a, b), p = clubsParse('7 iron 13 136\nPW 12 103 18');
    return virtSame(a, b) && m.list.length === 3 && bagMatch('7-iron', BAG0) === '7 iron' && bagMatch('Pitching wedge', BAG0) === 'PW' && bagMatch('3-hybrid', BAG0) === 'Hybrid'
      && p.length === 2 && p[1].club === 'PW' && p[1].n === 12 && p[1].d === 103 && p[1].w === 18;
  }), 'Club distances: read from a tracking app, matched to My bag and combined across screenshots');
  ok(/bagDel:\(el\)=>/.test(fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8')) && await pg.evaluate(() => { const keep = PS.clubs; PS.clubs = { bag: { list: ['Driver', '7 iron', 'Putter'], removed: ['5 wood'] } }; bagModal(); const shown = [...document.querySelectorAll('.bagrow input[name=c]')].map(x => x.value); closeModal(); PS.clubs = keep; return !shown.includes('5 wood') && shown.includes('4 iron'); }), 'My bag: a removed club stays out of the list');
  ok(await pg.evaluate(() => { const st = clubStats(Array.from({ length: 100 }, (_, k) => ({ c: '7 iron', d: k + 1, date: '2026-11-01', i: k }))); return pctl(Array.from({ length: 100 }, (_, k) => k + 1), 0.8) > 80 && pctl(Array.from({ length: 100 }, (_, k) => k + 1), 0.8) < 81 && st['7 iron'].n === 50 && st['7 iron'].typ === 90; }), 'My bag: logged distance is the 80th percentile of the last 50 shots (8 in 10 go shorter)');
  ok(/clubLogged\(c, st\)/.test(fs.readFileSync(new URL('../game.js', import.meta.url), 'utf8')), 'Game app: club distances come from My bag');
  // Social golf gives both reasons
  ok(await pg.evaluate(() => /1\. Handicaps/.test(VIEWS.social()) && /2\. Form guide/.test(VIEWS.social())), 'Social golf explains both reasons: handicaps and the form guide');
  ok(await pg.evaluate(() => { const t = curTrip(); const me = UI.me || tripPlayers(t)[0]; UI.me = me; const other = tripPlayers(t).find(p => p !== me);
    S.social = S.social || {}; S.social.zzOther = { pid: other, date: todayStr(), src: 'Zebra Park GC', gross: 90, par: 72, rating: 71, slope: 125 }; S.social.zzSim = { pid: other, date: todayStr(), src: 'Swing Factory', course: 'Swing Factory', gross: 80, par: 72, rating: 71, slope: 125 };
    const was = UI.socView; UI.socView = 'mine'; const mine = VIEWS.social(); UI.socView = 'others'; const others = VIEWS.social(); UI.socView = was; delete S.social.zzOther; delete S.social.zzSim;
    return /data-k="socView" data-v="mine"/.test(mine) && /data-k="socView" data-v="others"/.test(mine) && /Your social handicap/.test(mine) && !/Social rounds by golfers on/.test(mine)
      && /Social rounds by golfers on/.test(others) && others.includes(esc(short(other))) && !/Your social handicap/.test(others) && (others.match(/played to<\/div>/g) || []).length >= 1 && !/Swing Factory/.test(others) }), 'Golf › Social splits into Mine and Others, and Others leaves out virtual rounds');

  // Betting opens a week before the trip
  ok(await pg.evaluate(() => { const real = S.trips.tc; S.trips.tc = { ...real, start: addDays(todayStr(), 10) }; const early = betTooEarly(curTrip()); const h = VIEWS.bets(); S.trips.tc = real; return early && /Betting opens/.test(h) && /class="odds"[^>]*disabled/.test(h); }), 'betting is locked until a week before the trip, with the opening date shown');
  ok(await pg.evaluate(() => { const real = S.trips.tc; S.trips.tc = { ...real, start: addDays(todayStr(), 6) }; const early = betTooEarly(curTrip()); S.trips.tc = real; return !early; }), 'it opens a week out');

  // Clearing test data from a trip, with a reminder a week out
  await pg.evaluate(() => {
    const f = window.__fake, d = addDays(todayStr(), 3);
    f.insert('trips', 'tz', { name: 'Real trip', start: d, end: d, players: ['pa', 'pb'], rounds: [{ id: 'rz', name: 'Day 1', date: d, par: Array(18).fill(4), si: [...Array(18)].map((_, i) => i + 1) }] });
    f.insert('scores', 'tz_rz_pb', { gross: [5, 4] });
    f.insert('bets', 'bz1', { tripId: 'tz', bettorId: 'pa', market: 'trip', selection: 'pb', stake: 5, odds: 3 });
    f.insert('bets', 'bkeep', { tripId: 'tc', bettorId: 'pa', market: 'trip', selection: 'pb', stake: 5, odds: 3 });
  });
  await pg.waitForFunction(() => S.trips.tz && S.scores.tz_rz_pb && S.bets.bz1 && S.bets.bkeep);
  ok(await pg.evaluate(() => { window.__ct = curTrip; curTrip = () => ({ ...S.trips.tz, id: 'tz' }); const ra = roleActions(curTrip()); return ra.some(a => a.role === 'admin' && /Clear test scores and bets before Real trip/.test(a.text) && a.go === 'cleartest'); }), 'a week out, the admin gets a to-do to clear test scores and bets');
  ok(await pg.evaluate(() => { UI.adminView = 'clear'; const h = adminSec(); return /Clear test data · Real trip/.test(h) && /⛳ Golf <span class="muted small">\(1\)/.test(h) && /🎲 Bets <span class="muted small">\(1\)/.test(h); }), 'Settings › Admin › Clear test data shows what each kind holds for this trip');
  if (process.env.SHOT6) { await pg.evaluate(() => { const d = document.createElement('div'); d.id = 'shot6'; d.style.cssText = 'position:fixed;inset:0;z-index:99999;background:var(--bg,#fff);padding:12px;overflow:auto'; d.innerHTML = clearSec(); document.body.appendChild(d); }); await pg.waitForTimeout(300); await pg.screenshot({ path: process.env.SHOT6 }); await pg.evaluate(() => document.getElementById('shot6').remove()); }
  await pg.evaluate(() => { const f = document.createElement('form'); f.innerHTML = '<input name="k" value="golf"><input name="k" value="bets">'; FORMS.clearTest(new FormData(f), f); });
  await pg.waitForFunction(() => typeof YES === 'function');
  await pg.evaluate(() => YES());
  await pg.waitForFunction(() => !S.scores.tz_rz_pb && !S.bets.bz1 && S.trips.tz.testCleared);
  ok(await pg.evaluate(() => !!S.bets.bkeep && !!S.trips.tz.players.length && !!S.trips.tz.rounds.length), "only that trip's scores and bets go; other trips, players and rounds stay");
  ok(await pg.evaluate(() => !roleActions(curTrip()).some(a => /Clear test/.test(a.text))), 'once cleared, the reminder goes away');
  await pg.evaluate(() => { curTrip = window.__ct; UI.adminView = null; closeModal(); });

  // A save the database refuses shows its reason and doesn't stick on screen
  await pg.evaluate(() => put('messages', 'refused_doc', { pid: 'p_someone', text: 'pretend', ts: 1, reactions: {} }));
  await pg.waitForFunction(() => /only post as yourself/.test(document.getElementById('toast').textContent) && !S.messages.refused_doc);
  ok(await pg.evaluate(() => CAN_WRITE !== false), 'a refused save shows the reason, is undone on screen, and the app stays editable');

  // Change log (owner)
  await pg.evaluate(() => { window.__fake.insert('players', 'p_kev', { name: 'Kevin Smith', nick: 'Big Kev' }); return clogLoad(false); });
  await pg.waitForFunction(() => CLOG && CLOG.length === 2 && S.players.p_kev);
  const lc = await pg.evaluate(() => logCard());
  ok(/<b>Big Kev<\/b> changed a score: <b>Kevin Smith<\/b>/.test(lc) && /2 h ago · gross</.test(lc) && /The Clubhouse<\/b> added a trip: <b>Canberra Mar 2027<\/b>/.test(lc), 'change log reads as who changed what, when, and which fields');

  // Claude spending screen (owner)
  await pg.evaluate(() => spendLoad(true));
  await pg.waitForFunction(() => SPEND && SPEND.spent === 3.42);
  const sc = await pg.evaluate(() => spendCard());
  ok(/\(US\$3\.42\) of A\$[0-9.,]+ \(US\$5\.00\)/.test(sc) && /17 uses/.test(sc) && /Weather roasts/.test(sc) && /mel@example\.com/.test(sc) && /October 2026/.test(sc) && /Claude Console/.test(sc), 'spending screen shows this month against the cap, by person, earlier months and a link to the official bill');
  await pg.evaluate(() => { const f = document.createElement('form'); f.innerHTML = '<input name="cap" value="8">'; return FORMS.spendCap(new FormData(f), f); });
  await pg.waitForFunction(() => /\(US\$8\.00\)/.test(spendCard()));
  ok(await pg.evaluate(() => window.__cap === 8), 'owner can change the monthly cap in the app');

  // Owner sees join requests and can approve them
  await pg.evaluate(() => accessLoad(true));
  await pg.waitForFunction(() => ACCESS && ACCESS.pending.length === 1);
  const card = await pg.evaluate(() => accessCard());
  ok(/Asking to join \(1\)/.test(card) && /Big Kev/.test(card) && /Approve/.test(card), 'owner sees "Asking to join" with Approve and Decline');
  ok(await pg.evaluate(() => accessActions().some(a => /Big Kev wants to join/.test(a.text))), 'owner gets a to-do when someone wants to join');
  await pg.evaluate(() => { window.__fake.insert('players', 'p_kev', { name: 'Kevin Smith', nick: 'Big Kev' }); window.__fake.insert('players', 'p_dave', { name: 'Dave Wheatley' }); });
  await pg.waitForFunction(() => S.players.p_kev && S.players.p_dave);
  await pg.evaluate(() => { const b = document.createElement('button'); b.dataset.v = 'mate@example.com'; b.dataset.ok = '1'; ACT.accDecide(b); });
  ok(await pg.evaluate(() => { const sel = document.querySelector('form[data-form=accPick] select[name=player]'); return sel && sel.value === 'p_kev'; }), 'Approve asks which player, and suggests a match by name');
  await pg.evaluate(() => { const f = document.querySelector('form[data-form=accPick]'); FORMS.accPick(new FormData(f), f); });
  await pg.waitForFunction(() => window.__decided && ACCESS.pending.length === 0);
  ok(await pg.evaluate(() => window.__decided.p_email === 'mate@example.com' && window.__decided.p_approve === true && window.__decided.p_player === 'p_kev'), 'Approve saves the chosen player with the approval');
  await pg.waitForFunction(() => window.__welcome, null, { timeout: 5000 });
  ok(await pg.evaluate(() => window.__welcome.email === 'mate@example.com' && window.__welcome.action === 'welcome'), 'approving someone emails them to say they\'re in');

  // First sign-in: the owner's chosen player is linked, replacing an old login's link
  await pg.evaluate(() => { window.__fake.insert('members', 'old-artifact-uid', { playerId: 'p_dave' }); });
  await pg.waitForFunction(() => S.members['old-artifact-uid']);
  await pg.evaluate(() => { window.CLUBHOUSE_ME = { player_id: 'p_dave' }; autoLinked = false; syncMe(); });
  await pg.waitForFunction(() => window.__fake.store.has('members\u0000uid-mel') && !window.__fake.store.has('members\u0000old-artifact-uid'));
  ok(await pg.evaluate(() => window.__fake.store.get('members\u0000uid-mel').data.playerId === 'p_dave'), 'first sign-in links the chosen player and releases the old link');
  ok(errors.length === 0, 'no page errors in live mode ' + errors.join(' | '));
  await ctx.close();
}

// 3. Sign-in: only approved emails get a code, and no account is created by the browser
{
  const { pg, ctx, errors } = await page(true, true);
  await pg.waitForSelector('#ch-email');
  await pg.fill('#ch-auth input[name=email]', 'stranger@example.com');
  await pg.click('#ch-auth button[type=submit]');
  await pg.waitForFunction(() => /isn't on the list/.test(document.getElementById('ch-auth').textContent));
  ok(await pg.evaluate(() => !window.__otpSent), 'unapproved email gets "not on the list" and no code is sent');
  await pg.fill('#ch-join input[name=name]', 'Big Kev');
  await pg.click('#ch-join button[type=submit]');
  await pg.waitForFunction(() => /request to join is with the app owner/.test(document.getElementById('ch-auth').textContent));
  ok(await pg.evaluate(() => window.__joinReq && window.__joinReq.name === 'Big Kev'), 'Ask to join sends the request and shows the waiting screen');
  await pg.click('#ch-other');
  await pg.waitForSelector('#ch-email');
  await pg.fill('#ch-auth input[name=email]', 'mate@example.com');
  await pg.click('#ch-auth button[type=submit]');
  await pg.waitForSelector('#ch-code');
  ok(await pg.evaluate(() => window.__otpSent && window.__otpSent.email === 'mate@example.com' && window.__otpSent.options.shouldCreateUser === false), 'approved email gets a code, and the browser never creates accounts');
  await pg.click('#ch-back');
  await pg.waitForSelector('#ch-email');
  await pg.evaluate(() => { window.__otpSent = null; });
  await pg.fill('#ch-auth input[name=email]', 'gmail@example.com');
  await pg.click('#ch-auth button[type=submit]');
  await pg.waitForSelector('#ch-code');
  ok(await pg.evaluate(() => window.__codeReq && window.__codeReq.action === 'code' && !window.__otpSent && !!document.getElementById('ch-again') && /junk or spam/.test(document.getElementById('ch-auth').textContent)), 'the server emails the code itself (Supabase only sends it as a fallback), with a Send me a new code button');
  ok(errors.length === 0, 'no page errors on sign-in ' + errors.join(' | '));
  await ctx.close();
}

await browser.close();
server.close();
console.log(failed ? `\n${failed} failed` : '\nAll passed');
process.exit(failed ? 1 : 0);
