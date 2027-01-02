/* The Clubhouse Game (red app, theclubhousegolfweekend.com/game).
   Play 18 holes of a real course on its map, as yourself: you pick the club and aim, and the shot is worked out from
   your club distances, handicap, current form, tracked shots, the lie, and the sand and water on the hole.
   Games are kept apart from real rounds (private collection p_<login>_games). Loaded only by the red app. */
(function () {
  'use strict';
  var R = 6371000, RAD = Math.PI / 180;
  var LIVE = 'game-live';
  var ANIM = null; // the shot being drawn: {from,to,start,ms,txt}

  /* ---------------- geometry (metres, east = x, north = y) ---------------- */
  function xy(p, o) { return { x: (p.lon - o.lon) * RAD * R * Math.cos(o.lat * RAD), y: (p.lat - o.lat) * RAD * R }; }
  function ll(v, o) { return { lat: o.lat + v.y / (RAD * R), lon: o.lon + v.x / (RAD * R * Math.cos(o.lat * RAD)) }; }
  function ordSuf(n) { var t = n % 100; return t >= 11 && t <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th'; }
  function d2(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }
  function inPoly(p, poly) { var c = false; for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) { var a = poly[i], b = poly[j]; if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) c = !c; } return c; }
  function segDist(p, a, b) { var dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / L)) : 0; return Math.hypot(p.x - a.x - t * dx, p.y - a.y - t * dy); }
  function lineDist(p, line) { var m = Infinity; for (var i = 1; i < line.length; i++) m = Math.min(m, segDist(p, line[i - 1], line[i])); return line.length === 1 ? d2(p, line[0]) : m; }
  function cen(poly) { var x = 0, y = 0; poly.forEach(function (p) { x += p.x; y += p.y; }); return { x: x / poly.length, y: y / poly.length }; }
  function gauss() { var u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); }
  function rot(v, a) { var c = Math.cos(a), s = Math.sin(a); return { x: v.x * c - v.y * s, y: v.x * s + v.y * c }; }

  /* ---------------- the hole, from the downloaded map (or a plain made-up one) ---------------- */
  /* Does a map hole's length fit its par? (tee line to green, metres, generous for forward and back tees) */
  function mapLen(h) { var o = h.pts[0], L = h.pts.map(function (p) { return xy(p, o); }), t = 0; for (var i = 1; i < L.length; i++) t += d2(L[i - 1], L[i]); return Math.round(t); }
  function parFits(par, m) { return par === 3 ? m >= 50 && m <= 260 : par === 4 ? m >= 190 && m <= 530 : par === 5 ? m >= 360 && m <= 720 : true; }
  function holeGeo(G, n) {
    var M = window.gpsMaps && window.gpsMaps.get(G.courseId), data = M && M.data, par = G.par[n - 1], mapNote = null;
    var hs = data ? (data.holes || []).filter(function (h) { return h.n === n && h.pts && h.pts.length > 1; }) : [];
    /* Some maps number holes differently from the scorecard. If this hole's map length doesn't fit its par, use the
       next or previous map hole when that one fits (the map has two holes the wrong way round); otherwise play a plain hole. */
    /* Best: the scorecard's hole lengths. Pick the map hole (this number or up to two either side) whose length is closest. */
    var CL = (typeof S !== 'undefined' && S.courses && S.courses[G.courseId] && S.courses[G.courseId].len) || null, want = CL && num(CL[n - 1]);
    if (data && want) { var cand = (data.holes || []).filter(function (h) { return Math.abs(h.n - n) <= 2 && h.pts && h.pts.length > 1; }).map(function (h) { return { h: h, e: Math.abs(mapLen(h) - want) / want }; }).sort(function (a, b) { return a.e - b.e; });
      var own = cand.filter(function (c) { return c.h.n === n; })[0];
      if (cand.length && cand[0].e <= 0.2 && (!own || own.e > cand[0].e + 0.08)) { hs = [cand[0].h]; mapNote = 'The map numbers this hole as the ' + cand[0].h.n + ordSuf(cand[0].h.n) + ', so the game uses that one (it matches the scorecard\'s ' + want + ' m).'; }
      else if (own && own.e <= 0.2) hs = [own.h];
      else if (cand.length) { hs = []; mapNote = 'No hole on the map is close to the scorecard\'s ' + want + ' m, so this hole is played without the map.'; }
    } else
        if (hs.length && !hs.some(function (h) { return parFits(par, mapLen(h)); })) {
      var bad = mapLen(hs[0]), alt = (data.holes || []).filter(function (h) { return (h.n === n - 1 || h.n === n + 1) && h.pts && h.pts.length > 1 && parFits(par, mapLen(h)) && !parFits(G.par[h.n - 1], mapLen(h)); })[0];
      if (alt) { hs = [alt]; mapNote = 'The map numbers this hole as the ' + alt.n + ordSuf(alt.n) + ' (its ' + n + ordSuf(n) + ' is ' + bad + ' m, too long or short for a par ' + par + '), so the game uses that one.'; }
      else { hs = []; mapNote = 'The map\'s ' + n + ordSuf(n) + ' is ' + bad + ' m, which doesn\'t fit a par ' + par + ', so this hole is played without the map. The map or the saved scorecard may be wrong.'; }
    }
    if (hs.length) {
      if (hs.length > 1 && G.near) hs.sort(function (a, b) { return Math.hypot(a.pts[0].lat - G.near.lat, a.pts[0].lon - G.near.lon) - Math.hypot(b.pts[0].lat - G.near.lat, b.pts[0].lon - G.near.lon); });
      var line = hs[0].pts, o = line[0], L = line.map(function (p) { return xy(p, o); });
      var end = L[L.length - 1], green = null, bd = 80;
      (data.greens || []).forEach(function (g) { var gp = g.map(function (p) { return xy(p, o); }), c = cen(gp), dd = d2(c, end); if (dd < bd) { bd = dd; green = gp; } });
      var pin = placePin(green ? cen(green) : end, green, G.pins && G.pins[n - 1], end);
      var near = function (poly) { return poly.some(function (p) { return lineDist(p, L) < 70 || d2(p, pin) < 60; }); };
      var conv = function (arr) { return (arr || []).map(function (g) { return g.map(function (p) { return xy(p, o); }); }).filter(near); };
      var others = (data.greens || []).map(function (g) { return g.map(function (p) { return xy(p, o); }); }).filter(function (g) { return g !== green && near(g) && d2(cen(g), pin) > 20; });
      var obl = (data.ob || []).map(function (g) { return g.map(function (p) { return xy(p, o); }); }).filter(function (g) { return g.some(function (p) { return lineDist(p, L) < 120; }); });
      var bnd = (data.bound || []).map(function (g) { return g.map(function (p) { return xy(p, o); }); }).filter(function (g) { return inPoly(L[0], g) && inPoly(pin, g); }).sort(function (a, b) { return a.length - b.length; })[0] || null;
      return { note: mapNote, n: n, par: par, o: o, line: L, tee: L[0], pin: pin, green: green || circle(pin, 14), fairways: conv(data.fairways), bunkers: conv(data.bunkers), water: conv(data.water), others: others, ob: obl, bound: bnd, real: true };
    }
    var mu = madeUp(n, par); mu.pin = placePin(mu.pin, mu.green, G.pins && G.pins[n - 1], mu.pin); mu.note = mapNote; return mu;
  }
  /* Flag colour by where the pin sits on the green, seen from the way in: front third red, middle yellow, back third blue. */
  function pinPart(h) {
    if (h._pp) return h._pp; var a = h.line.length > 1 ? h.line[h.line.length - 2] : h.tee, L = d2(a, h.pin) || 1, ux = (h.pin.x - a.x) / L, uy = (h.pin.y - a.y) / L;
    var al = function (p) { return (p.x - a.x) * ux + (p.y - a.y) * uy; }, v = h.green.map(al), lo = Math.min.apply(null, v), hi = Math.max.apply(null, v), fr = hi > lo ? (al(h.pin) - lo) / (hi - lo) : 0.5;
    return (h._pp = fr < 1 / 3 ? 'front' : fr < 2 / 3 ? 'middle' : 'back');
  }
  function pinCol(h) { return { front: '#d6392f', middle: '#f2c400', back: '#2f6fd6' }[pinPart(h)]; }
  /* Today's pin sheet: a spot on each green, anywhere from the middle to a tucked pin near the edge. */
  function pinSheet() { var a = []; for (var i = 0; i < 18; i++) { var r = Math.random(); a.push({ a: Math.round(Math.random() * 360), r: Math.round((r < 0.2 ? r * 1.5 : 0.3 + r * 0.45) * 100) / 100 }); } return a; }
  function placePin(c, green, pp, end) {
    if (!pp || !green) return c;
    var th = pp.a * Math.PI / 180, ux = Math.cos(th), uy = Math.sin(th), edge = 0;
    for (var d = 0; d < 60; d += 0.5) { if (inPoly({ x: c.x + ux * d, y: c.y + uy * d }, green)) edge = d; else if (d > 2) break; }
    var dd = Math.min(edge - 3, edge * pp.r); if (dd <= 0) return c;
    return { x: c.x + ux * dd, y: c.y + uy * dd };
  }
  function circle(c, r) { var a = []; for (var i = 0; i < 20; i++) a.push({ x: c.x + r * Math.cos(i / 20 * 2 * Math.PI), y: c.y + r * 0.8 * Math.sin(i / 20 * 2 * Math.PI) }); return a; }
  function madeUp(n, par) {
    var len = par === 3 ? 150 : par === 5 ? 465 : 355, pin = { x: 0, y: len }, fw = par === 3 ? [] : [[{ x: -16, y: 150 }, { x: 16, y: 150 }, { x: 18, y: len - 25 }, { x: -18, y: len - 25 }]];
    return { n: n, par: par, o: null, line: [{ x: 0, y: 0 }, pin], tee: { x: 0, y: 0 }, pin: pin, green: circle(pin, 15), fairways: fw, bunkers: [circle({ x: 20, y: len - 12 }, 6), circle({ x: -21, y: len + 4 }, 5)], water: [], others: [], real: false };
  }

  /* ---------------- where the ball lies ---------------- */
  function cross2(a, b, c, d) { // do segments ab and cd cross?
    var o = function (p, q, r) { return (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x); };
    return o(a, b, c) * o(a, b, d) <= 0 && o(c, d, a) * o(c, d, b) < 0;
  }
  function overOB(h, from, p) { if (!from || !h.ob) return false; return h.ob.some(function (l) { for (var i = 1; i < l.length; i++) if (cross2(from, p, l[i - 1], l[i])) return true; return false; }); }
  function lieAt(h, p, from) {
    if (h.bound && !inPoly(p, h.bound)) return 'ob';
    if (overOB(h, from, p)) return 'ob';
    if (inPoly(p, h.green) || d2(p, h.pin) < 0.5) return 'green';
    if (h.water.some(function (w) { return inPoly(p, w); })) return 'water';
    if (h.bunkers.some(function (b) { return inPoly(p, b); })) return d2(p, h.pin) < 45 ? 'gbunker' : 'fbunker';
    if (h.fairways.some(function (f) { return inPoly(p, f); })) return 'fairway';
    if (!h.bound && !(h.ob && h.ob.length) && lineDist(p, h.line) > 55 && d2(p, h.pin) > 45 && !h.others.some(function (g) { return inPoly(p, g); })) return 'ob';
    return 'rough';
  }
  var LIE = { tee: 'Tee', fairway: 'Fairway', rough: 'Rough', fbunker: 'Fairway bunker', gbunker: 'Greenside bunker', green: 'Green', water: 'Water', ob: 'Out of bounds' };

  /* ---------------- the golfer: skill, clubs and putting ---------------- */
  function skill() {
    var hi = null, form = null; try { hi = hcpOf(UI.me); } catch (e) {} try { form = socialIndex(UI.me).hi; } catch (e) {}
    hi = num(hi); form = num(form);
    var h = hi != null && form != null ? 0.7 * hi + 0.3 * form : hi != null ? hi : form != null ? form : 18;
    return { h: Math.max(-4, Math.min(40, h)), hi: hi, form: form };
  }
  var BASE = { Driver: 210, '3 wood': 190, '5 wood': 178, Hybrid: 170, '3 iron': 165, '4 iron': 160, '5 iron': 152, '6 iron': 144, '7 iron': 136, '8 iron': 126, '9 iron': 116, PW: 105, GW: 92, AW: 92, SW: 78, LW: 62 };
  var WEDGE = /^(PW|GW|AW|SW|LW|Chip|Pitch)$|wedge|^\d{2}\s*°?$/i;
  /* Club distance = your estimate (My bag, or one from your handicap) blended with the average of your
     last 50 tracked shots with that club: (100 - n)% estimate + n% tracked average, n = shots used (max 50). */
  /* Club distances come from My bag in the Social app, so the two always agree: Expected = (100 − shots)% your distance
     + shots% logged, where logged is your 80th percentile shot from your last 50 (own tracked shots plus any uploaded
     from a shot-tracking app). Clubs with no distance set use one estimated from your handicap in its place. */
  function clubs(sk) {
    var list = []; try { list = myBag(); } catch (e) { list = Object.keys(BASE).concat('Putter'); }
    var st = {}; try { st = clubStats(); } catch (e) {}
    return list.filter(function (c) { return c !== 'Putter' && !isShortC(c); }).map(function (c) {
      var d = null, L = null, own = null; try { d = clubDist(c, st); L = clubLogged(c, st); own = bagDist(c); } catch (x) {}
      if (d == null) return null; var n = L ? Math.min(50, L.n) : 0;
      return { c: c, d: d, est: own == null && !n, base: own, n: n, avg: L ? L.typ : null, w: L && L.w, wn: L && (L.wn || L.n), imp: L && L.imp };
    }).filter(Boolean).sort(function (a, b) { return b.d - a.d; });
  }
  /* Short shots: furthest each goes, how it runs out, and how accurate it is (multiplies the spread). */
  var SHORT = { Chip: { max: 35, carry: 0.35, acc: 0.8 }, Pitch: { max: 80, carry: 0.85, acc: 1 }, Bunker: { max: 45, carry: 0.85, acc: 1.25 }, Trouble: { max: 90, carry: 0.6, acc: 1.1 } };
  /* Just off the green (fairway or rough, within about 3 m of the edge): the putter is the shot. */
  function offEdge(h, p) { return inPoly(p, h.green) ? 0 : lineDist(p, h.green.concat([h.green[0]])); }
  function onFringe(G, h) { return (G.lie === 'fairway' || G.lie === 'rough') && offEdge(h, G.ball) <= 3; }
  function shortOpts(G, h) {
    var to = d2(G.ball, h.pin), o = [];
    if (G.lie === 'tee' || G.lie === 'green') return o;
    if (to <= 45 && G.lie !== 'fbunker' && G.lie !== 'gbunker') o.push('Chip');
    if (to <= 100 && G.lie !== 'gbunker') o.push('Pitch');
    if (G.lie === 'fbunker' || G.lie === 'gbunker') o.push('Bunker');
    if (G.lie === 'rough' || G.lie === 'fbunker') o.push('Trouble');
    return o;
  }
  function isShortC(c) { return c === 'Chip' || c === 'Pitch' || c === 'Bunker' || c === 'Trouble'; }
  function guessBase(c) { var m = String(c).match(/(\d)\s*iron/i); if (m) return 190 - 8 * (+m[1]); m = String(c).match(/(\d)\s*wood/i); if (m) return 214 - 8 * (+m[1]); return null; }
  function clubKind(c) { c = String(c || '').trim(); return /driver|^dr$|^1w$/i.test(c) ? 'driver' : /wood|^\d\s*w$/i.test(c) ? 'wood' : /hybrid|rescue|^\d\s*h$/i.test(c) ? 'hybrid' : WEDGE.test(c) ? 'wedge' : /^[2-5]\s*i$|[2-5]\s*iron/i.test(c) ? 'long' : /^[89]\s*i$|[89]\s*iron/i.test(c) ? 'short' : 'mid'; }
  var LAT_K = { driver: 1.25, wood: 1.15, hybrid: 1.05, long: 1.1, mid: 1, short: 0.9, wedge: 0.8 };
  function puttBuckets() { var P = null; try { P = puttStats(mySocial()); } catch (e) {} var o = {}; (P && P.rows || []).forEach(function (r) { o[r.c] = r; }); return o; }
  function bucketOf(d) { return d < 0.5 ? 't' : d < 0.75 ? '0.5' : d < 1.25 ? '1' : d < 1.75 ? '1.5' : d < 2.5 ? '2' : d < 3.5 ? '3' : d < 5.5 ? '4-5' : d < 10.5 ? '6-10' : '10+'; }
  function makeChance(d, sk, PB) {
    if (d < 0.45) return 0.995;
    // Make rates that fall away like real ones (a long tail, not a cliff). Tour players hole half their 3 m putts;
    // a 14 handicapper about a third, with 1 m ≈ 85%, 2 m ≈ 55%, 5 m ≈ 13%, 10 m ≈ 3%.
    var d50 = Math.max(1.2, 3.0 - 0.06 * sk.h), p = 1 / (1 + Math.pow(d / d50, 2.3));
    var b = PB && PB[bucketOf(d)]; if (b && b.tries >= 4) { var w = b.tries / (b.tries + 10); p = (1 - w) * p + w * (b.made / b.tries); }
    return Math.max(0.01, Math.min(0.995, p));
  }

  /* ---------------- one shot ---------------- */
  // Planned shot: club full distance (or the aim distance for a wedge or chip), straight at the aim point.
  function plan(G, h, club, sk) {
    var lie = G.lie, from = G.ball, aim = G.aim || defaultAim(h, from, club, sk), toAim = d2(from, aim);
    var SH = SHORT[club];
    if (SH) { var Ds = Math.min(toAim, SH.max * (club === 'Trouble' && lie === 'fbunker' ? 0.7 : 1)); return { club: club, from: from, aim: aim, dir: Math.atan2(aim.x - from.x, aim.y - from.y), D: Math.max(1, Ds), kind: 'wedge', part: true, short: SH, lie: lie, full: SH.max }; }
    var c = clubs(sk).filter(function (x) { return x.c === club; })[0]; var full = c ? c.d : 120;
    var kind = clubKind(club), part = (kind === 'wedge' && toAim < full) || d2(from, h.pin) < 40, cw = c && c.w ? { w: c.w, n: c.wn || 1, d: c.d } : null;
    var mult = lie === 'rough' ? 0.88 : lie === 'fbunker' ? (kind === 'driver' || kind === 'wood' ? 0.55 : 0.78) : lie === 'gbunker' ? 0.6 : (kind === 'driver' && lie !== 'tee') ? 0.9 : 1;
    var D = part ? Math.min(toAim, full * 1.05) : full * mult;
    return { club: club, from: from, aim: aim, dir: Math.atan2(aim.x - from.x, aim.y - from.y), D: D, kind: kind, part: part, lie: lie, full: full, cw: cw };
  }
  function spread(P, sk) {
    var h = sk.h, lieK = P.lie === 'rough' ? 1.2 : P.lie === 'fbunker' ? 1.35 : P.lie === 'gbunker' ? 1.6 : 1;
    if (P.short) { lieK = (P.club === 'Bunker' ? 1 : P.club === 'Trouble' ? 1.05 : lieK) * P.short.acc; }
    var ang = (P.part ? 3 + 0.2 * h : (2 + 0.18 * h) * LAT_K[P.kind]) * lieK * RAD;
    // Your own spread with this club, from a dispersion chart: the oval holds most shots, so about 4 standard deviations across
    if (P.cw && !P.part) { var angW = Math.atan(P.cw.w / 4 / P.cw.d) * lieK, wt = P.cw.n / (P.cw.n + 10); ang = (1 - wt) * ang + wt * angW; }
    var dsd = P.part ? Math.max(1.2, P.D * (0.07 + 0.005 * h)) * lieK : P.D * (0.04 + 0.003 * h) * lieK;
    var mis = (0.02 + 0.009 * h) * (P.lie === 'rough' ? 1.6 : P.lie === 'fbunker' ? 2.2 : P.lie === 'gbunker' ? 2.6 : 1) * (P.part ? 0.6 : 1);
    if (P.club === 'Bunker' || P.club === 'Trouble') mis = (0.02 + 0.008 * h) * (P.lie === 'gbunker' ? 1.3 : 1);
    if (P.club === 'Chip') mis *= 0.7;
    return { ang: ang, dsd: dsd, mis: Math.min(0.5, mis) };
  }
  function rollFrac(kind, lie) { if (lie === 'green') return kind === 'wedge' ? 0.03 : 0.06; if (lie === 'fairway') return { driver: 0.11, wood: 0.08, hybrid: 0.06, long: 0.05, mid: 0.04, short: 0.03, wedge: 0.015 }[kind]; if (lie === 'rough') return 0.02; return 0; }
  /* Mishits, the way they really happen: long clubs mostly go sideways (slice, hook, push, pull),
     irons and wedges get thinned or hit heavy, and the odd shank. Angles are + to the right for a right-hander. */
  var MISS = {
    slice: { f: [0.88, 0.97], a: [12, 24], cv: 1, txt: '🍌 Sliced it.' }, hook: { f: [0.92, 1.06], a: [-22, -12], cv: -1, txt: '↩️ Hooked it.' },
    push: { f: [0.93, 1], a: [6, 12], cv: 0, txt: '➡️ Pushed it.' }, pull: { f: [0.96, 1.05], a: [-12, -6], cv: 0, txt: '⬅️ Pulled it.' },
    top: { f: [0.3, 0.55], a: [-3, 3], cv: 0, low: true, txt: '😬 Topped it.' }, heavy: { f: [0.5, 0.75], a: [-3, 3], cv: 0, txt: '😬 Hit it heavy.' },
    thin: { f: [0.88, 1.15], a: [-4, 4], cv: 0, low: true, txt: '😬 Thinned it.' }, shank: { f: [0.35, 0.6], a: [35, 50], cv: 0, low: true, txt: '😱 Shanked it.' }
  };
  function missType(P) {
    var k = P.kind, r = Math.random(), t = P.short || P.part ? [['heavy', 0.45], ['thin', 0.35], ['shank', 0.08], ['pull', 0.12]]
      : k === 'driver' || k === 'wood' || k === 'hybrid' || k === 'long' ? [['slice', 0.36], ['hook', 0.2], ['push', 0.15], ['pull', 0.15], ['top', 0.08], ['heavy', 0.06]]
      : [['thin', 0.26], ['heavy', 0.26], ['pull', 0.15], ['push', 0.13], ['slice', 0.1], ['shank', 0.05], ['hook', 0.05]];
    for (var i = 0; i < t.length; i++) { r -= t[i][1]; if (r <= 0) return t[i][0]; } return t[0][0];
  }
  function rr(a) { return a[0] + Math.random() * (a[1] - a[0]); }
  function strike(G, h, P, sk, sp) {
    var bad = Math.random() < sp.mis, miss = bad ? missType(P) : null, M = miss && MISS[miss];
    var off = gauss() * sp.ang;
    // A right-hander's draw or pull runs further than a fade or slice: the left of the landing oval sits further up the hole
    // Your expected distance is already a good strike, so a flush one only goes a touch past it (a little more with a draw); poor contact takes plenty off
    var ng = gauss() * sp.dsd, shape = P.short || P.part ? 1 : Math.min(1.025, 1 - 0.6 * off);
    // A named miss already carries its own distance (a slice loses 7-20%, a top much more): don't stack extra loss on it.
    // A decent strike loses at most about an eighth; anything shorter comes from a heavy, thin or topped shot.
    var dn = M ? Math.max(-0.02 * P.D, Math.min(0.02 * P.D, ng * 0.25)) : ng > 0 ? ng * 0.1 : Math.max(-0.12 * P.D, ng);
    var dist = Math.max(1, P.D * (M ? rr(M.f) : 1) * (M ? 1 : shape) + dn), dir = P.dir + off + (M ? rr(M.a) * RAD : 0);
    // Shape in the air (for the picture): a slice bends right, a hook left, a good shot a gentle draw or fade
    var cv = M ? M.cv * (0.06 + Math.random() * 0.05) : (off > 0 ? 1 : -1) * Math.min(0.03, Math.abs(off) * 0.6);
    var carryF = P.short ? P.short.carry : P.part ? 0.85 : 1 - rollFrac(P.kind, 'fairway');
    var land = { x: P.from.x + Math.sin(dir) * dist * carryF, y: P.from.y + Math.cos(dir) * dist * carryF };
    if (M && M.low) { var lowF = miss === 'top' ? 0.35 : 0.6; land = { x: P.from.x + Math.sin(dir) * dist * lowF, y: P.from.y + Math.cos(dir) * dist * lowF }; }
    var ll1 = lieAt(h, land, P.from), roll = ll1 === 'water' || ll1 === 'fbunker' || ll1 === 'gbunker' || ll1 === 'ob' ? 0 : M && M.low ? dist - d2(P.from, land) : dist * (P.short ? 1 - P.short.carry : P.part ? 0.15 : rollFrac(P.kind, ll1));
    var end = { x: land.x + Math.sin(dir) * roll, y: land.y + Math.cos(dir) * roll };
    // Rolling past the pin on the green: it doesn't run on for ever
    if (ll1 === 'green' && d2(end, h.pin) > d2(land, h.pin) && d2(land, h.pin) < 6) end = { x: (land.x + end.x) / 2, y: (land.y + end.y) / 2 };
    // From sand, a mishit (or any club but a bunker shot from a greenside bunker) can stay in
    if ((P.lie === 'gbunker' || P.lie === 'fbunker') && bad && (P.club === 'Bunker' ? Math.random() < 0.6 : true)) {
      var stay = { x: P.from.x + Math.sin(dir) * (1 + Math.random() * 2), y: P.from.y + Math.cos(dir) * (1 + Math.random() * 2) };
      if (lieAt(h, stay) === P.lie) return { end: stay, land: stay, bad: true, miss: 'heavy', cv: 0, dist: d2(P.from, stay), stayed: true };
    }
    return { end: end, land: land, bad: bad, miss: miss, cv: cv, low: !!(M && M.low), dist: d2(P.from, end) };
  }
  // The chance this shot comes off: share of 300 tries that finish on fairway or green (or close, for a short one).
  // The rings: simulate the shot with mishits left out (roll still in) and fit the ovals that hold 60 and 90 in 100 of where the ball finishes.
  var CONF = 0.9, CONF_IN = 0.6, C80 = { k: '', v: null };
  function conf80(G, h, P, sk, sp, S) {
    var key = [G.id, G.n, Math.round(G.ball.x), Math.round(G.ball.y), P.club || G.club, Math.round(P.dir * 1000), Math.round(P.D), G.lie].join('|');
    if (C80.k === key) return C80.v;
    var spN = Object.assign({}, sp, { mis: 0 }), pts = [], N = 240; for (var i = 0; i < N; i++) { var st = strike(G, h, P, sk, spN); if (st && st.end && !st.miss) pts.push(S(st.end)); }
    var v = null; if (pts.length > 20) {
      var mx = 0, my = 0; pts.forEach(function (q) { mx += q.x; my += q.y; }); mx /= pts.length; my /= pts.length;
      var sxx = 0, syy = 0, sxy = 0; pts.forEach(function (q) { var dx = q.x - mx, dy = q.y - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }); sxx /= pts.length; syy /= pts.length; sxy /= pts.length;
      var det = sxx * syy - sxy * sxy; if (det > 1e-6) {
        var md = pts.map(function (q) { var dx = q.x - mx, dy = q.y - my; return (syy * dx * dx - 2 * sxy * dx * dy + sxx * dy * dy) / det; }).sort(function (a, b) { return a - b; });
        var tr = (sxx + syy) / 2, dd = Math.sqrt(Math.max(0, (sxx - syy) * (sxx - syy) / 4 + sxy * sxy)), rot = 0.5 * Math.atan2(2 * sxy, sxx - syy) / RAD;
        var ring = function (c) { var qv = md[Math.floor(c * (md.length - 1))]; return { cx: mx, cy: my, rx: Math.max(6, Math.sqrt((tr + dd) * qv)), ry: Math.max(6, Math.sqrt(Math.max(0, tr - dd) * qv)), rot: rot }; };
        v = ring(CONF); v.half = ring(CONF_IN);
      }
    }
    C80.k = key; C80.v = v; return v;
  }
  function odds(G, h, P, sk) {
    var sp = spread(P, sk), ok = 0, haz = 0, N = 300, close = d2(P.from, h.pin) < 60;
    for (var i = 0; i < N; i++) { var s = strike(G, h, P, sk, sp), l = lieAt(h, s.end, P.from); if (l === 'water' || l === 'ob' || l === 'fbunker' || l === 'gbunker') haz++; else if (l === 'green' || (l === 'fairway' && !close) || (close && d2(s.end, h.pin) < 6)) ok++; }
    return { ok: Math.round(ok / N * 100), haz: Math.round(haz / N * 100), sp: sp };
  }
  function defaultAim(h, from, club, sk) {
    var c = clubs(sk).filter(function (x) { return x.c === club; })[0], full = SHORT[club] ? SHORT[club].max : c ? c.d : 150, toPin = d2(from, h.pin);
    if (club === 'Trouble' && full < toPin - 5) { var bt = h.pin, bdt = Infinity; for (var k = 1; k < h.line.length; k++) { var A = h.line[k - 1], B = h.line[k]; for (var u = 0; u <= 1; u += 0.02) { var q2 = { x: A.x + (B.x - A.x) * u, y: A.y + (B.y - A.y) * u }, dd = d2(from, q2); if (dd <= full && d2(q2, h.pin) < toPin && d2(q2, h.pin) < bdt) { bdt = d2(q2, h.pin); bt = q2; } } } return bt; }
    if (full >= toPin - 5) return { x: h.pin.x, y: h.pin.y };
    // Along the hole's line, the club's distance out
    var best = h.pin, bd = Infinity; for (var i = 1; i < h.line.length; i++) { var a = h.line[i - 1], b = h.line[i]; for (var t = 0; t <= 1; t += 0.02) { var q = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }, e = Math.abs(d2(from, q) - full); if (e < bd && d2(q, h.pin) < toPin) { bd = e; best = q; } } }
    return best;
  }
  function suggest(h, G, sk) {
    var to = d2(G.ball, h.pin), cs = clubs(sk), pick = null;
    if (G.lie === 'green' || onFringe(G, h)) return 'Putter';
    if (G.lie === 'gbunker' && to <= 45) return 'Bunker';
    if (G.lie !== 'tee' && G.lie !== 'fbunker' && G.lie !== 'gbunker' && to <= 25) return 'Chip';
    if (G.lie !== 'tee' && G.lie !== 'gbunker' && to <= 60) return 'Pitch';
    if (G.lie === 'tee' && h.par >= 4) { pick = cs.filter(function (x) { return x.d <= to - 30; })[0] || cs[cs.length - 1]; return pick.c; }
    var mult = G.lie === 'rough' ? 0.88 : G.lie === 'fbunker' ? 0.78 : 1;
    cs = cs.filter(function (x) { return clubKind(x.c) !== 'driver'; }); if (G.lie === 'fbunker' || G.lie === 'gbunker') cs = cs.filter(function (x) { return !/wood|hybrid/i.test(x.c); });
    pick = cs.slice().reverse().filter(function (x) { return x.d * mult >= to - 4; })[0]; return (pick || cs[0]).c;
  }

  /* ---------------- strokes gained: sharper where you gain shots, looser where you lose them ---------------- */
  // Uses your latest strokes gained upload (yellow app › Virtual). Each 0.1 strokes gained moves that kind of shot
  // about 0.6 of a handicap shot, capped at 6 either way.
  var SG_K = 6;
  function sgRow(G, h, club) {
    var R = null; try { R = typeof sgLatest === 'function' ? sgLatest() : null; } catch (e) {} if (!R) return null;
    var cats = R.cats || [], to = d2(G.ball, h.pin), find = function (re) { return cats.filter(function (c) { return re.test(c.name); })[0] || null; };
    var bands = cats.filter(function (c) { return c.lo != null && c.hi != null; });
    if (club === 'Putter' || G.lie === 'green') return find(/putt/i);
    if (G.lie === 'tee' && h.par >= 4) return find(/driv|tee/i);
    if (club === 'Bunker' || G.lie === 'gbunker') return find(/bunker|sand/i) || find(/short|around|chip|pitch/i) || band(bands, to);
    if (club === 'Chip' || club === 'Pitch' || to < 40) return find(/short|around|chip|pitch|wedge/i) || band(bands, to);
    return band(bands, to) || find(/approach|iron/i);
  }
  function band(bands, to) {
    if (!bands.length) return null;
    var hit = bands.filter(function (c) { return to >= c.lo && to <= c.hi; })[0]; if (hit) return hit;
    var lo = bands.reduce(function (a, b) { return b.lo < a.lo ? b : a; }), hi = bands.reduce(function (a, b) { return b.hi > a.hi ? b : a; });
    if (to > hi.hi) return hi; if (to < lo.lo && to >= lo.lo - 25) return lo; return null;
  }
  function shotSkill(G, h, club, sk) {
    var r = sgRow(G, h, club); if (!r) return sk;
    var dh = Math.max(-6, Math.min(6, -SG_K * r.sg));
    return { h: Math.max(-6, Math.min(40, sk.h + dh)), hi: sk.hi, form: sk.form, sg: r, base: sk.h };
  }
  function sgNote(sk2) { if (!sk2 || !sk2.sg) return ''; var r = sk2.sg; return '<div class="tiny muted" style="margin:0 0 6px">📈 Strokes gained, ' + esc(r.name) + ': <b style="color:' + (r.sg < 0 ? '#c0362c' : '#2e8b47') + '">' + (r.sg > 0 ? '+' : '') + r.sg.toFixed(2) + '</b>, so this plays like a <b>' + (Math.round(sk2.h * 10) / 10) + '</b> handicap shot (you\'re ' + (Math.round(sk2.base * 10) / 10) + ').</div>'; }

  /* ---------------- playing a hole ---------------- */
  function live() { var G = lsGet(LIVE, null); return G && G.v === 1 ? G : null; }
  function save(G) { lsSet(LIVE, G); }
  function newHole(G, n) { G.n = n; G.ball = { x: 0, y: 0 }; G.lie = 'tee'; G.aim = null; G.club = null; G.cur = { g: 0, putts: 0, pen: 0, sand: 0, fw: null, shots: [], pd: [] }; var h = holeGeo(G, n); G.ball = { x: h.tee.x, y: h.tee.y }; return h; }
  function hit(club) {
    var G = live(); if (!G || ANIM) return; var h = holeGeo(G, G.n), sk = skill();
    if (G.lie === 'green' || club === 'Putter') return putt(G, h, shotSkill(G, h, 'Putter', sk), G.lie !== 'green');
    sk = shotSkill(G, h, club, sk);
    var P = plan(G, h, club, sk), sp = spread(P, sk), s = strike(G, h, P, sk, sp), lie = lieAt(h, s.end, G.ball), from = G.ball, note = s.stayed ? '😩 Didn\'t get out of the bunker.' : '';
    G.cur.g++; var shot = { c: club, from: from, to: s.end, lie: lie, d: Math.round(d2(from, s.end)), bad: s.bad, miss: s.miss || null, cv: s.cv || 0, was: G.lie };
    if (G.lie === 'fbunker' || G.lie === 'gbunker') G.cur.sand++;
    if (lie === 'water') { G.cur.g++; G.cur.pen++; var back = s.end; for (var k = 0; k < 80 && lieAt(h, back) === 'water'; k++) back = { x: back.x + (from.x - s.end.x) * 0.03, y: back.y + (from.y - s.end.y) * 0.03 }; G.ball = back; G.lie = 'rough'; note = '💦 In the water. One-shot penalty, dropped where it went in.'; }
    else if (lie === 'ob') { G.cur.g++; G.cur.pen++; G.lie = G.lie === 'tee' ? 'tee' : G.lie; note = '🚫 Out of bounds. Stroke and distance: play again from where you were.'; }
    else { G.ball = s.end; G.lie = lie; if (s.stayed) note += ' ' + fd(d2(G.ball, h.pin)) + ' to the pin.'; }
    // Fairway hit: the tee shot on a par 4 or 5
    if (shot.was === 'tee' && h.par >= 4 && G.cur.fw == null) G.cur.fw = lie === 'fairway' || lie === 'green';
    var toPin = d2(G.ball, h.pin);
    // A chip or approach that finishes very close can drop
    if (lie === 'green' && d2(from, h.pin) < 50 && toPin < 3 && Math.random() < 0.09 * (1 - toPin / 3)) { G.ball = { x: h.pin.x, y: h.pin.y }; finishHole(G, h, shot, '📏 ' + club + ': ' + fd(d2(from, h.pin)) + '. 🎯 Holed it from off the green!'); return animate({ kind: 'shot', h: h, from: from, land: s.land, end: { x: h.pin.x, y: h.pin.y }, aim: P.aim, club: club, ck: P.kind, short: P.short ? club : null, out: 'holed', bad: s.bad, txt: G.msg }); }
    if (lie === 'green' && G.cur.gir == null) G.cur.gir = G.cur.g <= h.par - 2;
    G.cur.shots.push(shot); G.aim = null; G.club = null;
    var carry = d2(from, s.land || s.end), tot = d2(from, s.end);
    var dist = '📏 ' + club + ': ' + fd(tot) + (lie !== 'water' && lie !== 'ob' && tot - carry > 2 ? ' (' + fd(carry) + ' carry, ' + fd(tot - carry) + ' roll)' : '') + '. ';
    var txt = dist + (s.bad ? (s.stayed ? '' : (MISS[s.miss] || { txt: '😬 Mishit.' }).txt + ' ') : '') + (note || (LIE[lie] + (lie === 'green' ? ', ' + fd(toPin, 'putt') + ' from the hole' : ', ' + fd(toPin) + ' to the pin')));
    G.msg = txt; save(G);
    animate({ kind: 'shot', h: h, from: from, land: s.land, end: s.end, aim: P.aim, club: club, ck: P.kind, short: P.short ? club : null, out: s.stayed ? 'stayed' : lie, bad: s.bad, miss: s.miss, cv: s.cv, low: s.low, close: lie === 'green' && toPin < 3, gir: lie === 'green' && G.cur.gir, tee: shot.was === 'tee' && h.par >= 4, txt: txt });
  }
  function putt(G, h, sk, fringe) {
    var d = d2(G.ball, h.pin), PB = puttBuckets(), p = makeChance(d, sk, PB) * (fringe ? 0.7 : 1), from = G.ball;
    // A putt from off the green is a stroke but not a putt on the card (the same as most stats apps)
    G.cur.g++; if (!fringe) { G.cur.putts++; G.cur.pd.push(bucketOf(d)); }
    if (Math.random() < p) { G.cur.shots.push({ c: 'Putter', from: from, to: h.pin, lie: 'holed', d: Math.round(d * 10) / 10 }); G.ball = { x: h.pin.x, y: h.pin.y }; save(G); finishHole(G, h, null, d > 6 ? '🎉 Drained it from ' + fd(d, 'putt') + '!' : 'In the hole.', from); return animate({ kind: 'putt', h: h, from: from, end: { x: h.pin.x, y: h.pin.y }, out: 'holed', d: d, txt: G.msg }); }
    var long = Math.random() < (fringe ? 0.25 : 0.35), err = Math.abs(gauss() * (0.06 * d + 0.12) + (0.07 * d + 0.18)) * (1 + 0.015 * sk.h) * (fringe ? 1.3 : 1);
    var dir = Math.atan2(h.pin.x - from.x, h.pin.y - from.y) + gauss() * (0.05 + 0.002 * sk.h), run = d + (long ? err : -err);
    var end = { x: from.x + Math.sin(dir) * run, y: from.y + Math.cos(dir) * run };
    if (d2(end, h.pin) < 0.25) end = { x: h.pin.x + 0.3, y: h.pin.y };
    var el = inPoly(end, h.green) ? 'green' : lieAt(h, end); if (el === 'water' || el === 'ob' || el === 'fbunker' || el === 'gbunker') el = 'rough';
    G.cur.shots.push({ c: 'Putter', from: from, to: end, lie: el, d: Math.round(d * 10) / 10 }); G.ball = end; G.lie = el; G.club = null; G.aim = null;
    if (fringe && el === 'green' && G.cur.gir == null) G.cur.gir = false;
    var txt = '📏 Putt from ' + fd(d, 'putt') + (fringe ? ' (off the green)' : '') + '. ' + (long ? 'Ran past. ' : 'Left it short. ') + fd(d2(end, h.pin), 'putt') + ' left.'; G.msg = txt; save(G); animate({ kind: 'putt', h: h, from: from, end: end, out: long ? 'long' : 'short', d: d, left: d2(end, h.pin), txt: txt });
  }
  function finishHole(G, h, shot, txt, from) {
    if (shot) G.cur.shots.push(shot);
    var st = strokesOn(G.ch, G.si[h.n - 1]), pts = holePts(G.cur.g, h.par, st);
    if (G.cur.gir == null) G.cur.gir = G.cur.g - G.cur.putts <= h.par - 2;
    G.holes[h.n - 1] = { g: G.cur.g, putts: G.cur.putts, pen: G.cur.pen, sand: G.cur.sand, fw: G.cur.fw, gir: !!G.cur.gir, pts: pts, picked: !!G.cur.picked, pd: G.cur.pd, shots: G.cur.shots.map(function (s) { return { c: s.c, d: s.d, lie: s.lie, bad: !!s.bad, miss: s.miss || null }; }) };
    var vp = G.cur.g - h.par, word = G.cur.picked ? 'Picked up, no points left' : G.cur.g === 1 ? 'Hole in one!' : vp <= -3 ? 'Albatross!' : vp === -2 ? 'Eagle!' : vp === -1 ? 'Birdie!' : vp === 0 ? 'Par' : vp === 1 ? 'Bogey' : vp === 2 ? 'Double bogey' : '+' + vp;
    G.done = G.holes.every(function (x) { return x; }); G.msg = txt + ' ' + word + ' (' + G.cur.g + ', ' + pts + ' pt' + (pts === 1 ? '' : 's') + ')';
    G.holeDone = true; G.result = vp; save(G);
    if (G.done) store(G);
  }
  function store(G) {
    var tot = totals(G), rec = { fmt: fmtOf(G), course: G.course, courseId: G.courseId, rating: G.rating, slope: G.slope, date: G.date, tee: G.tee || '', hi: G.hi, ch: G.ch, par: G.par, si: G.si, holes: G.holes, gross: tot.g, pts: tot.p, putts: tot.putts, ts: Date.now() };
    if (G.roast) rec.roast = G.roast;
    try { pput('games', G.id, rec); } catch (e) {}
    if (!G.roast && !G.roasting) roastRound(G);
  }
  /* ---------------- the end-of-round roast ---------------- */
  function roastFacts(G) {
    var tot = totals(G), vp = function (v) { return v > 0 ? '+' + v : v === 0 ? 'E' : String(v); }, L = [];
    L.push('Course: ' + G.course + '. Handicap ' + G.hi + ' (' + G.ch + ' shots). Score ' + tot.g + ' (' + vp(tot.vp) + '), ' + tot.p + ' Stableford points, ' + tot.putts + ' putts, fairways ' + tot.fw + '/' + tot.fwN + ', greens in regulation ' + tot.gir + '/18, penalties ' + tot.pen + ', bunker shots ' + tot.sand + '.');
    var out = 0, inn = 0; G.holes.forEach(function (x, i) { if (x) { if (i < 9) out += x.g; else inn += x.g; } }); L.push('Front nine ' + out + ', back nine ' + inn + '.');
    var nm = function (d) { return d <= -2 ? 'eagle' : d === -1 ? 'birdie' : d === 0 ? 'par' : d === 1 ? 'bogey' : d === 2 ? 'double bogey' : d === 3 ? 'triple bogey' : (d + ' over par'); };
    var hs = G.holes.map(function (x, i) { return x ? { n: i + 1, par: G.par[i], g: x.g, d: x.g - G.par[i], pts: x.pts, putts: x.putts, pen: x.pen } : null; }).filter(Boolean);
    var worst = hs.slice().sort(function (a, b) { return b.d - a.d; }).slice(0, 2), best = hs.slice().sort(function (a, b) { return a.d - b.d; })[0];
    worst.forEach(function (h) { L.push('Worst: hole ' + h.n + ', par ' + h.par + ', took ' + h.g + ' (' + nm(h.d) + ')' + (h.pen ? ', ' + h.pen + ' penalty' : '') + (h.putts >= 3 ? ', ' + h.putts + ' putts' : '') + '.'); });
    if (best) L.push('Best: hole ' + best.n + ', par ' + best.par + ', ' + best.g + ' (' + nm(best.d) + ').');
    var tp = hs.filter(function (h) { return h.putts >= 3; }).length, blob = hs.filter(function (h) { return h.pts === 0; }).length; L.push('Three-putts: ' + tp + '. Holes with no points: ' + blob + '.');
    var mc = {}; G.holes.forEach(function (x) { (x && x.shots || []).forEach(function (s) { if (s.miss) mc[s.miss] = (mc[s.miss] || 0) + 1; if (s.lie === 'water') mc.water = (mc.water || 0) + 1; if (s.lie === 'ob') mc['out of bounds'] = (mc['out of bounds'] || 0) + 1; }); });
    var mk = Object.keys(mc); if (mk.length) L.push('Bad shots: ' + mk.map(function (k) { var one = mc[k] === 1, w = { slice: 'slice', hook: 'hook', push: 'push', pull: 'pull', top: 'topped shot', heavy: 'heavy shot', thin: 'thinned shot', shank: 'shank' }[k]; return mc[k] + ' ' + (w ? w + (one ? '' : k === 'push' ? 'es' : 's') : k === 'water' ? (one ? 'ball' : 'balls') + ' in the water' : (one ? 'ball' : 'balls') + ' out of bounds'); }).join(', ') + '.');
    var lg = 0; G.holes.forEach(function (x) { (x && x.shots || []).forEach(function (s, j) { if (j === 0 && s.c === 'Driver' && s.d > lg) lg = s.d; }); }); if (lg) L.push('Longest drive: ' + Math.round(lg) + ' m.');
    return L.join('\n');
  }
  async function roastRound(G) {
    if (typeof SAMPLE !== 'function') return; G.roasting = true; save(G); render();
    var first = String(nameOf(UI.me) || 'the golfer').split(' ')[0];
    try {
      window.PERS_TAG = 'game';
      var r = await SAMPLE('You are a cheeky golf roast comic. ' + first + ' just finished a round in The Clubhouse Game, a golf simulation that plays as them, using their real club distances and handicap. Write a roast-style round summary in Australian English, no em dashes: a punchy headline on the first line, then 3 to 5 short sentences. Tease the worst holes, the misses and the putting, but give grudging credit for anything good. Keep it good-natured: about the golf, never about the person\'s looks, family or anything personal. Use only these facts and get the numbers exactly right:\n\n' + roastFacts(G), { cache: false });
      var t = String(r && r.text || '').trim().slice(0, 900);
      var G2 = live(); if (G2 && G2.id === G.id) { G2.roast = t || null; G2.roasting = false; save(G2); }
      var rec = (PS.games || {})[G.id]; if (rec && t) { rec.roast = t; try { pput('games', G.id, rec); } catch (e) {} }
    } catch (e) { var G3 = live(); if (G3 && G3.id === G.id) { G3.roasting = false; G3.roastErr = true; save(G3); } }
    render();
  }
  ACT.gmRoast = function () { var G = live(); if (G && G.done) { G.roastErr = false; save(G); roastRound(G); } };
  function roastBox(G) {
    if (!G) return '';
    if (G.roast) return '<div class="card" style="background:#fff4f2;border-color:#f3c5bf"><h3 style="margin:0 0 6px">🔥 The roast</h3><div style="white-space:pre-wrap;line-height:1.45">' + esc(G.roast) + '</div></div>';
    if (!G.done) return '';
    if (G.roasting) return '<div class="card" style="background:#fff4f2;border-color:#f3c5bf"><h3 style="margin:0 0 6px">🔥 The roast</h3><p class="small muted" style="margin:0">Claude is reading your card and sharpening the knives…</p></div>';
    return '<div class="card" style="background:#fff4f2;border-color:#f3c5bf"><h3 style="margin:0 0 6px">🔥 The roast</h3><p class="small muted" style="margin:0 0 8px">' + (G.roastErr ? 'That didn\'t come through.' : 'Want your round roasted?') + '</p><button class="btn block" data-act="gmRoast" style="background:#b3261e">🔥 Roast my round</button></div>';
  }
  function totals(G) { var g = 0, p = 0, pu = 0, vp = 0, n = 0, fw = 0, fwN = 0, gir = 0, pen = 0, sand = 0; G.holes.forEach(function (x, i) { if (!x) return; n++; g += x.g; p += x.pts || 0; pu += x.putts; vp += x.g - G.par[i]; if (x.fw != null) { fwN++; if (x.fw) fw++; } if (x.gir) gir++; pen += x.pen; sand += x.sand; }); return { g: g, p: p, putts: pu, vp: vp, n: n, fw: fw, fwN: fwN, gir: gir, pen: pen, sand: sand }; }
  function fd(m, kind) { if (m == null) return ''; if (kind === 'putt') { var ft = typeof myUnit === 'function' && myUnit('putt') === 'ft'; return ft ? Math.round(m / 0.3048) + ' ft' : (m < 10 ? Math.round(m * 10) / 10 : Math.round(m)) + ' m'; } return pDu(m) + ' ' + pUl(); }

  /* ---------------- drawing the hole ---------------- */
  var W = 270, H = 520;
  function view(h, G) {
    var up = Math.atan2(h.pin.x - h.tee.x, h.pin.y - h.tee.y), pts = [G.ball, h.pin];
    if (G.aim) pts.push(G.aim);
    if (G.lie === 'tee') pts = h.line.concat([h.pin]);
    if (G.lie === 'green') pts = [G.ball, h.pin].concat(h.green);
    var rs = pts.map(function (p) { return rot(p, up); }), minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    rs.forEach(function (v) { minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y); });
    var m = G.lie === 'green' ? 4 : 30, sx = Math.max(maxX - minX + 2 * m, G.lie === 'green' ? 24 : 90), sy = Math.max(maxY - minY + 2 * m, G.lie === 'green' ? 34 : 130);
    var k = Math.min(W / sx, H / sy), cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    return { up: up, k: k, cx: cx, cy: cy, S: function (p) { var v = rot(p, up); return { x: W / 2 + (v.x - cx) * k, y: H / 2 - (v.y - cy) * k }; },
      back: function (sxp, syp) { var v = { x: (sxp - W / 2) / k + cx, y: -(syp - H / 2) / k + cy }; return rot(v, -up); } };
  }
  function draw(h, G, V, sk) {
    var S = V.S, f = function (v) { return v.toFixed(1); };
    var poly = function (pp, fill, ex) { return '<polygon points="' + pp.map(function (p) { var s = S(p); return f(s.x) + ',' + f(s.y); }).join(' ') + '" fill="' + fill + '"' + (ex || '') + '/>'; };
    var svg = '<rect width="' + W + '" height="' + H + '" fill="#5d8d4c"/>';
    h.others.forEach(function (g) { svg += poly(g, '#7aa863'); });
    h.fairways.forEach(function (g) { svg += poly(g, '#86bb67'); });
    h.water.forEach(function (g) { svg += poly(g, '#4a8cc4'); });
    h.bunkers.forEach(function (g) { svg += poly(g, '#ece0b6', ' stroke="#d6c58f" stroke-width="1"'); });
    svg += poly(h.green, '#a6dd88', ' stroke="#f4fbef" stroke-width="2"');
    var pl = function (pp) { return pp.map(function (p) { var q = S(p); return f(q.x) + ',' + f(q.y); }).join(' '); };
    if (h.bound) svg += '<polyline points="' + pl(h.bound) + '" fill="none" stroke="#fff" stroke-width="2" stroke-dasharray="2 7" stroke-linecap="round" opacity=".9"/>';
    (h.ob || []).forEach(function (l) { svg += '<polyline points="' + pl(l) + '" fill="none" stroke="#fff" stroke-width="2.5" stroke-dasharray="2 7" stroke-linecap="round"/>'; });

    var t = S(h.tee); svg += '<rect x="' + f(t.x - 7) + '" y="' + f(t.y - 4) + '" width="14" height="8" rx="2" fill="#9fcf80" stroke="#fff" stroke-width="1"/>';
    var pin = S(h.pin); svg += '<line x1="' + f(pin.x) + '" y1="' + f(pin.y) + '" x2="' + f(pin.x) + '" y2="' + f(pin.y - 26) + '" stroke="#fff" stroke-width="2"/><path d="M' + f(pin.x) + ',' + f(pin.y - 26) + ' l15,5 l-15,5z" fill="' + pinCol(h) + '"/><circle cx="' + f(pin.x) + '" cy="' + f(pin.y) + '" r="2.5" fill="#1d2420"/>';
    (G.cur && G.cur.shots || []).forEach(function (s) { var a = S(s.from), b = S(s.to), L0 = d2(s.from, s.to) || 1, cvm = -(s.cv || 0) * L0 * 2;
      var cw = S({ x: (s.from.x + s.to.x) / 2 + (s.to.y - s.from.y) / L0 * cvm, y: (s.from.y + s.to.y) / 2 - (s.to.x - s.from.x) / L0 * cvm });
      svg += '<path d="M' + f(a.x) + ',' + f(a.y) + ' Q' + f(cw.x) + ',' + f(cw.y) + ' ' + f(b.x) + ',' + f(b.y) + '" fill="none" stroke="rgba(255,255,255,.6)" stroke-width="2" stroke-dasharray="4 4"/>';
      var dd = s.d != null ? s.d : d2(s.from, s.to); if (Math.hypot(b.x - a.x, b.y - a.y) > 40 && s.c !== 'Putter') svg += '<text x="' + f((a.x + b.x) / 2 + 10) + '" y="' + f((a.y + b.y) / 2) + '" font-size="12" font-weight="700" fill="#fff" stroke="#1d2420" stroke-width="3" paint-order="stroke" style="font-family:system-ui,sans-serif">' + esc(String(s.c)) + ' ' + pDu(dd) + '</text>'; });
    var b = S(G.ball);
    if (!G.holeDone && G.lie !== 'green' && G.club) {
      var skD = shotSkill(G, h, G.club, sk), P = plan(G, h, G.club, skD), sp = spread(P, skD), a = S(P.aim), land = { x: G.ball.x + Math.sin(P.dir) * P.D, y: G.ball.y + Math.cos(P.dir) * P.D }, L = S(land);
      // The landing oval from the spread: sideways from the start line, long/short from strike, and (full shots) left runs long, right runs short
      var angDeg = Math.atan2(L.x - b.x, -(L.y - b.y)) / RAD, kk = P.short || P.part ? 0 : 0.6, sl = Math.tan(sp.ang) * P.D;
      var vx = sl * sl, vy = kk * kk * sl * sl + sp.dsd * sp.dsd, cxy = kk * sl * sl; // screen frame: x right, y down (towards you)
      var tr = (vx + vy) / 2, dt = Math.sqrt(Math.max(0, (vx - vy) * (vx - vy) / 4 + cxy * cxy)), phi = 0.5 * Math.atan2(2 * cxy, vx - vy) / RAD;
      var across = Math.max(6, 2 * Math.sqrt(tr + dt) * V.k), along = Math.max(6, 2 * Math.sqrt(Math.max(0, tr - dt)) * V.k);
      svg += '<g id="gmAimG" data-bx="' + f(b.x) + '" data-by="' + f(b.y) + '" data-ax="' + f(a.x) + '" data-ay="' + f(a.y) + '" data-d="' + f(Math.hypot(a.x - b.x, a.y - b.y)) + '">';
      var E80 = conf80(G, h, P, skD, sp, S), el = function (e, st) { return '<ellipse cx="' + f(e.cx) + '" cy="' + f(e.cy) + '" rx="' + f(e.rx) + '" ry="' + f(e.ry) + '" transform="rotate(' + f(e.rot) + ' ' + f(e.cx) + ' ' + f(e.cy) + ')" ' + st + '/>'; };
      if (E80) svg += el(E80, 'fill="none" stroke="#ff8a3d" stroke-width="1.6" stroke-dasharray="6 4"') + el(E80.half, 'fill="rgba(255,230,102,.22)" stroke="#ffe066" stroke-width="1.5" stroke-dasharray="3 3"');
      else svg += '<ellipse cx="' + f(L.x) + '" cy="' + f(L.y) + '" rx="' + f(across) + '" ry="' + f(along) + '" transform="rotate(' + f(angDeg + phi) + ' ' + f(L.x) + ' ' + f(L.y) + ')" fill="rgba(255,230,102,.22)" stroke="#ffe066" stroke-width="1.5" stroke-dasharray="3 3"/>';
      svg += '<line x1="' + f(b.x) + '" y1="' + f(b.y) + '" x2="' + f(L.x) + '" y2="' + f(L.y) + '" stroke="#fff" stroke-width="2.5"/>';
      svg += '<circle cx="' + f(a.x) + '" cy="' + f(a.y) + '" r="7" fill="none" stroke="#fff" stroke-width="2.5"/><circle cx="' + f(a.x) + '" cy="' + f(a.y) + '" r="2" fill="#fff"/>';
      var lab = function (x, y, txt, c) { return '<text x="' + f(x) + '" y="' + f(y) + '" text-anchor="middle" font-size="17" font-weight="800" fill="' + c + '" stroke="#1d2420" stroke-width="4" paint-order="stroke" style="font-family:system-ui,sans-serif">' + txt + '</text>'; };
      svg += lab((b.x + L.x) / 2 + (L.x < b.x ? 40 : -40), (b.y + L.y) / 2 + 6, esc(String(G.club)) + ' ' + pDu(P.D), '#fff');
      if (d2(land, h.pin) > 8) svg += lab((L.x + pin.x) / 2 + 34, (L.y + pin.y) / 2 + 6, pDu(d2(land, h.pin)) + ' left', '#ffe066');
      svg += '</g>';
    }
    if (!G.holeDone) svg += '<g id="gmGolfer"><text x="' + f(b.x - 16) + '" y="' + f(b.y + 2) + '" font-size="26" text-anchor="middle">🏌️</text></g>';
    svg += '<circle id="gmBall" cx="' + f(b.x) + '" cy="' + f(b.y) + '" r="4.5" fill="#fff" stroke="#1d2420" stroke-width="1.5"/>';
    var rail = G.holeDone ? '' : railHtml(h, G);
    return '<div style="display:flex;border-radius:14px;overflow:hidden;background:#5d8d4c">' + (rail ? '<div style="flex:0 0 25%;background:#24381f;color:#fff">' + rail + '</div>' : '') +
      '<div style="position:relative;flex:1;min-width:0"><svg id="gmMap" data-act="gmTap" viewBox="0 0 ' + W + ' ' + H + '" style="display:block;width:100%;height:auto;max-height:62vh;touch-action:pan-y" onpointerdown="GAME.aimDown(event)" aria-label="Hole ' + h.n + ' map">' + svg + '</svg>' + (h.real ? (h.bound || (h.ob && h.ob.length) ? '<div class="tiny" style="position:absolute;left:6px;right:6px;bottom:6px;color:#fff;opacity:.9;text-shadow:0 1px 2px rgba(0,0,0,.6)">··· Out of bounds</div>' : '') : '<div class="tiny" style="position:absolute;left:6px;right:6px;bottom:6px;color:#fff;opacity:.85">No map for this hole, so it\'s a plain one</div>') + '</div></div>';
  }
  /* ---------------- commentary ---------------- */
  function pick(a) { return a[Math.floor(Math.random() * a.length)]; }
  function sayPre(A) {
    if (A.kind === 'putt') return A.d > 8 ? pick(['Just get it close…', 'Lag it up…', 'Plenty of pace…']) : pick(['Get going…', 'Hold your line…', 'Come on…']);
    if (A.out === 'ob') return pick(['FORE!!', 'FORE RIGHT!', 'Fore! Heads up!', 'Oh no… FORE!']);
    if (A.out === 'water') return pick(['Get over… get over!', 'Oh no, not there…', 'Carry… carry!']);
    if (A.miss === 'slice' || A.miss === 'push') return pick(['Stay left… stay left!', 'Fore right!', 'Come back… come back!']);
    if (A.miss === 'hook' || A.miss === 'pull') return pick(['Hold up… hold up!', 'Fore left!', 'Stay right!']);
    if (A.miss === 'shank') return pick(['FORE!!', 'Oh no… FORE RIGHT!', 'Heads!']);
    if (A.bad) return pick(['Ugh…', 'Oh no…', 'That\'s not good…']);
    if (A.short === 'Chip') return pick(['Release… release…', 'Run, run…', 'Track it…']);
    if (A.short === 'Bunker') return pick(['Get out…', 'Splash it…', 'Up and out…']);
    if (A.short === 'Trouble') return pick(['Just get it back in play…', 'Keep it low…', 'Find the short stuff…']);
    if (A.tee) return pick(['Go on… go on!', 'Hold that line!', 'Get in the fairway!']);
    return pick(['Be the right club!', 'Sit down!', 'Go… go…', 'Covering the flag…']);
  }
  function sayPost(A) {
    if (A.kind === 'putt') {
      if (A.out === 'holed') return A.d > 6 ? pick(['GET IN THE HOLE! What a putt!', 'Drained it! Great putt!', 'Never in doubt!']) : A.d > 2 ? pick(['Great putt!', 'In the middle!', 'Get in!']) : pick(['Knock-in. Thank you.', 'Tap-in.', 'Easy.']);
      if (A.out === 'short') return pick(['Never up, never in.', 'Didn\'t hit it hard enough.', 'Left it short. Again.']);
      return A.left < 1 ? pick(['Bit firm, but that\'s fine.', 'Gimme range.']) : pick(['Too firm!', 'Brave putt… coming back.', 'Got a bit excited there.']);
    }
    if (A.out === 'holed') return pick(['GET IN! Holed it!', 'Are you kidding me?! In the hole!', 'Drinks are on me!']);
    if (A.out === 'ob') return pick(['That\'s gone. Reload.', 'Somebody\'s getting a free ball.', 'Out of bounds. Lovely.']);
    if (A.out === 'water') return pick(['Splash. Of course.', 'A donation to the fish.', 'Don\'t even look at it.']);
    if (A.out === 'stayed') return pick(['Still in the sand. Deep breaths.', 'Stayed in. Course knowledge.', 'Rake it and try again.']);
    if (A.out === 'fbunker' || A.out === 'gbunker') return pick(['Not the sand…', 'Beach holiday.', 'Bunker. Of course.']);
    if (A.bad) return pick(({ slice: ['Big banana ball.', 'Sliced it. Again.', 'Left the face wide open.'], hook: ['Snap hook. Lovely.', 'Turned it over way too much.', 'Duck hook!'],
      push: ['Pushed it right.', 'Hung on to that one.', 'Blocked it.'], pull: ['Pulled it.', 'Came over the top.', 'Yanked it left.'], top: ['Topped it. Nobody saw that.', 'Worm burner.'],
      heavy: ['Caught it heavy.', 'Took half the fairway with it.', 'Fat. Felt that in the wrists.'], thin: ['Thinned it. Stings the hands.', 'Bladed it!', 'Skulled it.'], shank: ['The dreaded shank.', 'Don\'t say it. Don\'t say the word.', 'Hosel rocket.'] })[A.miss] || ['Struck that off the toe.']);
    if (A.close) return pick(['Look at that! Tap-in range.', 'Stiff!', 'Get the putter out, that\'s close!']);
    if (A.out === 'green') return A.gir ? pick(['Green in regulation. I\'ll take it.', 'On the dance floor.', 'Hit the green!']) : pick(['On the green.', 'That\'ll do.', 'On the dance floor.']);
    if (A.out === 'fairway') return A.tee ? pick(['Right down the middle!', 'Fairway. Boring golf, good golf.', 'Striped it!']) : pick(['Good leave.', 'Nicely placed.', 'Fairway, happy with that.']);
    return pick(['Just in the rough. Playable.', 'Bit of a flier lie.', 'Missed the short grass.']);
  }

  /* ---------------- the shot camera ---------------- */
  var CW = 360, CH = 320, FOC = 330;
  function camAt(pos, f, z, pitch) { return { x: pos.x, y: pos.y, z: z, fx: f.x, fy: f.y, cp: Math.cos(pitch), sp: Math.sin(pitch) }; }
  function proj(C, p) {
    var vx = p.x - C.x, vy = p.y - C.y, vz = (p.z || 0) - C.z, dx = vx * C.fx + vy * C.fy, lat = vx * C.fy - vy * C.fx;
    var depth = dx * C.cp - vz * C.sp, up = dx * C.sp + vz * C.cp;
    return { X: CW / 2 + FOC * lat / depth, Y: CH / 2 - FOC * up / depth, d: depth };
  }
  function depthOf(C, p) { var vx = p.x - C.x, vy = p.y - C.y, vz = (p.z || 0) - C.z; return (vx * C.fx + vy * C.fy) * C.cp - vz * C.sp; }
  function clip(C, poly) { // keep the part of a ground polygon in front of the camera
    var out = [], N = 0.8; for (var i = 0; i < poly.length; i++) { var a = poly[i], b = poly[(i + 1) % poly.length], da = depthOf(C, a), db = depthOf(C, b);
      if (da >= N) out.push(a); if ((da >= N) !== (db >= N)) { var t = (N - da) / (db - da); out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: 0 }); } }
    return out;
  }
  function fillPoly(ctx, C, poly, col, stroke) { var q = clip(C, poly); if (q.length < 3) return; ctx.beginPath(); q.forEach(function (p, i) { var s2 = proj(C, p); if (i) ctx.lineTo(s2.X, s2.Y); else ctx.moveTo(s2.X, s2.Y); }); ctx.closePath(); ctx.fillStyle = col; ctx.fill(); if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); } }
  function trees(h) { // a tree line either side of the hole, the same every time for a hole
    if (h._trees) return h._trees; var t = [], seed = h.n * 9301 + 49297, rnd = function () { seed = (seed * 9301 + 49297) % 233280; return seed / 233280; };
    for (var i = 1; i < h.line.length; i++) { var a = h.line[i - 1], b = h.line[i], L = d2(a, b), ux = (b.x - a.x) / L, uy = (b.y - a.y) / L;
      for (var s2 = 0; s2 < L; s2 += 14 + rnd() * 10) [-1, 1].forEach(function (side) { var off = 48 + rnd() * 30; t.push({ x: a.x + ux * s2 + uy * off * side, y: a.y + uy * s2 - ux * off * side, r: 3 + rnd() * 3, ht: 8 + rnd() * 8, g: rnd() }); }); }
    var e = h.line[h.line.length - 1], f = h.line[h.line.length - 2] || h.tee, L2 = d2(f, e) || 1, ux2 = (e.x - f.x) / L2, uy2 = (e.y - f.y) / L2;
    for (var k = -6; k <= 6; k++) t.push({ x: e.x + ux2 * (55 + rnd() * 20) + uy2 * k * 12, y: e.y + uy2 * (55 + rnd() * 20) - ux2 * k * 12, r: 3 + rnd() * 3, ht: 9 + rnd() * 8, g: rnd() });
    h._trees = t; return t;
  }
  function scene(ctx, C, h, putting) {
    var hz = CH / 2 - FOC * C.sp / C.cp, sky = ctx.createLinearGradient(0, 0, 0, Math.max(10, hz));
    sky.addColorStop(0, '#7fb6e8'); sky.addColorStop(1, '#d7ecf7'); ctx.fillStyle = sky; ctx.fillRect(0, 0, CW, Math.max(0, hz) + 1);
    var gr = ctx.createLinearGradient(0, hz, 0, CH); gr.addColorStop(0, '#3f6f35'); gr.addColorStop(1, '#4f8a3e'); ctx.fillStyle = gr; ctx.fillRect(0, hz, CW, CH - hz);
    if (putting) { fillPoly(ctx, C, circle(h.pin, 45), '#66a24c'); fillPoly(ctx, C, circle(h.pin, Math.max(14, d2(h.pin, cen(h.green)) + 16)), '#86c867'); }
    h.others.forEach(function (g) { fillPoly(ctx, C, g, '#79b65f'); });
    h.fairways.forEach(function (g) { fillPoly(ctx, C, g, '#74b356'); });
    h.water.forEach(function (g) { fillPoly(ctx, C, g, '#3f86c7', '#2f6ea8'); });
    h.bunkers.forEach(function (g) { fillPoly(ctx, C, g, '#eadcae', '#d4c38c'); });
    fillPoly(ctx, C, h.green, '#9ddc7c', '#c9efb6');
    // trees, furthest first
    trees(h).map(function (t) { return { t: t, d: depthOf(C, t) }; }).filter(function (o) { return o.d > 2; }).sort(function (a, b) { return b.d - a.d; }).forEach(function (o) {
      var t = o.t, base = proj(C, t), top = proj(C, { x: t.x, y: t.y, z: t.ht }), k = FOC / o.d, r = t.r * k;
      if (base.X < -60 || base.X > CW + 60) return;
      ctx.fillStyle = '#5a4630'; ctx.fillRect(base.X - Math.max(1, 0.3 * k), top.Y + r * 0.6, Math.max(2, 0.6 * k), base.Y - top.Y - r * 0.6);
      ctx.fillStyle = t.g < 0.5 ? '#2f5a2a' : '#3a6b31'; ctx.beginPath(); ctx.ellipse(base.X, top.Y + r * 0.3, r, r * 1.15, 0, 0, Math.PI * 2); ctx.fill();
    });
    // the hole, the flagstick and the flag
    var cup = proj(C, h.pin); if (cup.d > 0.3) {
      var k2 = FOC / cup.d; ctx.fillStyle = '#1b2a1b'; ctx.beginPath(); ctx.ellipse(cup.X, cup.Y, Math.max(1.2, 0.054 * k2), Math.max(0.6, 0.054 * k2 * Math.min(1, C.z / Math.max(1, cup.d) * 2 + 0.15)), 0, 0, Math.PI * 2); ctx.fill();
      var top2 = proj(C, { x: h.pin.x, y: h.pin.y, z: 2.2 }); ctx.strokeStyle = '#f5f5f5'; ctx.lineWidth = Math.max(1, 0.025 * k2); ctx.beginPath(); ctx.moveTo(cup.X, cup.Y); ctx.lineTo(top2.X, top2.Y); ctx.stroke();
      ctx.fillStyle = pinCol(h); ctx.beginPath(); ctx.moveTo(top2.X, top2.Y); ctx.lineTo(top2.X + Math.max(6, 0.5 * k2), top2.Y + Math.max(2, 0.18 * k2)); ctx.lineTo(top2.X, top2.Y + Math.max(4, 0.36 * k2)); ctx.fill();
    }
  }
  function drawBall(ctx, C, p, trail) {
    if (trail && trail.length > 1) { ctx.lineCap = 'round'; for (var i = 1; i < trail.length; i++) { var a = proj(C, trail[i - 1]), b = proj(C, trail[i]); if (a.d < 0.5 || b.d < 0.5) continue; ctx.strokeStyle = 'rgba(255,255,255,' + (0.15 + 0.6 * i / trail.length).toFixed(2) + ')'; ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(a.X, a.Y); ctx.lineTo(b.X, b.Y); ctx.stroke(); } }
    var sh = proj(C, { x: p.x, y: p.y, z: 0 }), q = proj(C, p); if (q.d < 0.3) return;
    var r = Math.max(2.2, 0.0214 * FOC / q.d);
    if (p.z > 0.05) { ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.beginPath(); ctx.ellipse(sh.X, sh.Y, r, r * 0.4, 0, 0, Math.PI * 2); ctx.fill(); }
    ctx.fillStyle = '#fff'; ctx.strokeStyle = 'rgba(0,0,0,.45)'; ctx.lineWidth = 0.8; ctx.beginPath(); ctx.arc(q.X, q.Y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
  }
  function drawGolfer(ctx, C, ball, f, finish) { // a right-hander seen from behind, standing on the left of the ball
    var r = { x: f.y, y: -f.x }, feet = { x: ball.x - r.x * 0.75 - f.x * 0.1, y: ball.y - r.y * 0.75 - f.y * 0.1 }, b = proj(C, feet); if (b.d < 0.5) return;
    var k = FOC / b.d, X = b.X, Y = b.Y, P = function (dx, dy) { return [X + dx * k, Y - dy * k]; };
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    var line = function (pts, w, col) { ctx.strokeStyle = col; ctx.lineWidth = w * k; ctx.beginPath(); pts.forEach(function (q, i) { var s2 = P(q[0], q[1]); if (i) ctx.lineTo(s2[0], s2[1]); else ctx.moveTo(s2[0], s2[1]); }); ctx.stroke(); };
    var hipX = finish ? 0.08 : 0, sh = finish ? [0.12, 1.42] : [0.02, 1.38];
    line([[-0.16, 0], [hipX - 0.08, 0.86]], 0.14, '#27323f'); line([[0.18, 0], [hipX + 0.08, 0.86]], 0.14, '#27323f');
    line([[hipX, 0.9], sh], 0.32, '#b3261e');
    if (finish) { line([sh, [0.32, 1.55], [0.12, 1.78]], 0.09, '#e8c39e'); line([[0.12, 1.78], [-0.55, 2.0]], 0.035, '#222'); }
    else { line([sh, [0.32, 0.95], [0.5, 0.62]], 0.09, '#e8c39e'); line([[0.5, 0.62], [0.78, 0.02]], 0.035, '#222'); }
    var hd = P(sh[0], sh[1] + 0.2); ctx.fillStyle = '#e8c39e'; ctx.beginPath(); ctx.arc(hd[0], hd[1], 0.12 * k, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#1d2420'; ctx.beginPath(); ctx.arc(hd[0], hd[1] - 0.03 * k, 0.125 * k, Math.PI, 0); ctx.fill();
  }
  /* The golfer over a putt, in 3D so it sits right on the green: side-on to the line, bent over, a pendulum stroke. sw > 0 is the backstroke. */
  function drawPutter(ctx, C, ball, f, sw) {
    var r = { x: f.y, y: -f.x }, W = function (side, along, z) { return { x: ball.x - r.x * side + f.x * along, y: ball.y - r.y * side + f.y * along, z: z }; };
    var seg = function (a, b, w, col) { var A = proj(C, a), B = proj(C, b); if (A.d < 0.3 || B.d < 0.3) return; ctx.strokeStyle = col; ctx.lineWidth = Math.max(1, w * FOC / ((A.d + B.d) / 2)); ctx.beginPath(); ctx.moveTo(A.X, A.Y); ctx.lineTo(B.X, B.Y); ctx.stroke(); };
    ctx.lineCap = 'round'; ctx.lineJoin = 'round';
    var hip = W(0.62, 0, 0.88), sh = W(0.38, 0, 1.32), hands = W(0.16, -sw * 0.12, 0.72), head = W(0.27, 0.02, 1.5);
    var club = W(0.05, -sw * 0.38, 0.03), shadow = proj(C, W(0.4, 0, 0)), k = FOC / Math.max(0.5, shadow.d);
    ctx.fillStyle = 'rgba(0,0,0,.18)'; ctx.beginPath(); ctx.ellipse(shadow.X, shadow.Y, 0.55 * k, 0.12 * k, 0, 0, Math.PI * 2); ctx.fill();
    seg(W(0.6, -0.2, 0), W(0.62, -0.05, 0.86), 0.13, '#27323f'); seg(W(0.6, 0.2, 0), W(0.62, 0.05, 0.86), 0.13, '#27323f');
    seg(hip, sh, 0.3, '#b3261e');
    seg(sh, W(0.2, -sw * 0.06, 1.02), 0.09, '#e8c39e'); seg(W(0.2, -sw * 0.06, 1.02), hands, 0.08, '#e8c39e');
    seg(hands, club, 0.025, '#333'); seg(W(0.05, -sw * 0.38 - 0.05, 0.02), W(0.05, -sw * 0.38 + 0.05, 0.02), 0.045, '#888');
    var hd = proj(C, head); if (hd.d > 0.3) { var hk = FOC / hd.d; ctx.fillStyle = '#e8c39e'; ctx.beginPath(); ctx.arc(hd.X, hd.Y, 0.11 * hk, 0, Math.PI * 2); ctx.fill(); ctx.fillStyle = '#1d2420'; ctx.beginPath(); ctx.arc(hd.X, hd.Y - 0.03 * hk, 0.115 * hk, Math.PI, 0); ctx.fill(); }
  }
  function splash(ctx, C, p, t) { var q = proj(C, p); if (q.d < 0.5) return; var k = FOC / q.d; for (var i = 0; i < 3; i++) { var rr = (0.6 + t * 4 + i * 0.9) * k; ctx.strokeStyle = 'rgba(255,255,255,' + Math.max(0, 0.8 - t * 0.8 - i * 0.2).toFixed(2) + ')'; ctx.lineWidth = 1.5; ctx.beginPath(); ctx.ellipse(q.X, q.Y, rr, rr * 0.3, 0, 0, Math.PI * 2); ctx.stroke(); }
    if (t < 0.6) { ctx.fillStyle = 'rgba(220,240,255,.9)'; for (var j = 0; j < 8; j++) { var a = j / 8 * Math.PI, up = Math.sin(t / 0.6 * Math.PI) * (1.5 + (j % 3)) * k; ctx.beginPath(); ctx.arc(q.X + Math.cos(a) * (0.5 + t * 2) * k * (j % 2 ? 1 : -1), q.Y - up, Math.max(1, 0.12 * k), 0, Math.PI * 2); ctx.fill(); } } }
  function apexOf(A, carry) {
    if (A.short === 'Chip') return Math.max(1.2, carry * 0.12); if (A.short === 'Trouble') return Math.max(1.5, carry * 0.06);
    if (A.short === 'Bunker') return Math.max(4, carry * 0.35); if (A.short === 'Pitch' || carry < 70) return Math.max(3, carry * 0.28);
    return A.low ? carry * 0.04 : A.bad && A.miss === 'heavy' ? carry * 0.2 : { driver: 30, wood: 27, hybrid: 26, long: 25, mid: 26, short: 27, wedge: 26 }[A.ck] || 26;
  }
  /* Distances down the left, like the GPS on a real round: the green (back, middle, front) and the sand and water ahead. */
  function railHtml(h, G) {
    var b = G.ball, toPin = d2(b, h.pin), u = { x: (h.pin.x - b.x) / (toPin || 1), y: (h.pin.y - b.y) / (toPin || 1) };
    var along = function (p) { return (p.x - b.x) * u.x + (p.y - b.y) * u.y; }, cross = function (p) { return (p.x - b.x) * u.y - (p.y - b.y) * u.x; };
    var cell = function (l, v, big, col) { return '<div style="padding:7px 8px;border-bottom:1px solid rgba(255,255,255,.12)"><div style="font-size:11px;letter-spacing:.04em;text-transform:uppercase;opacity:.75">' + l + '</div><div style="font-weight:800;font-size:' + (big ? 26 : 20) + 'px;line-height:1.1' + (col ? ';color:' + col : '') + '">' + v + '</div></div>'; };
    if (G.lie === 'green') return cell('To hole', pDu(toPin), true, '#ffe066') + '<div style="padding:6px 8px;font-size:11px;opacity:.7">' + pUl() + '</div>';
    var gd = h.green.map(function (p) { return d2(b, p); }), out = cell('Back', pDu(Math.max.apply(null, gd))) + cell({ front: '🚩 Front pin', middle: '🚩 Middle pin', back: '🚩 Back pin' }[pinPart(h)], pDu(toPin), true, { front: '#ff8a7e', middle: '#ffe066', back: '#8fbaff' }[pinPart(h)]) + cell('Front', pDu(Math.min.apply(null, gd)));
    var hz = [];
    [['Bunker', h.bunkers, '#eadcae'], ['Water', h.water, '#6fb1ea']].forEach(function (pair) { pair[1].forEach(function (poly) {
      var pts = poly.filter(function (p) { return Math.abs(cross(p)) <= 30 && along(p) > 5; }); if (!pts.length) return;
      var a = pts.map(along), reach = Math.min.apply(null, a), carry = Math.max.apply(null, a); if (reach > toPin + 10) return;
      var side = cross(cen(poly)); hz.push({ k: pair[0], col: pair[2], reach: reach, carry: carry, side: Math.abs(side) < 6 ? '' : side > 0 ? ' R' : ' L' }); }); });
    hz.sort(function (x, y) { return x.reach - y.reach; }).slice(0, 3).forEach(function (x) {
      out += '<div style="padding:7px 8px;border-bottom:1px solid rgba(255,255,255,.12)"><div style="font-size:11px;letter-spacing:.04em;text-transform:uppercase;opacity:.75"><span style="display:inline-block;width:9px;height:9px;border-radius:50%;background:' + x.col + ';margin-right:4px"></span>' + x.k + x.side + '</div>' +
        '<div style="display:flex;justify-content:space-between;font-size:13px;margin-top:2px"><span style="opacity:.75">Reach</span><b style="font-size:16px">' + pDu(x.reach) + '</b></div><div style="display:flex;justify-content:space-between;font-size:13px"><span style="opacity:.75">Carry</span><b style="font-size:16px">' + pDu(x.carry) + '</b></div></div>'; });
    return out + '<div style="padding:6px 8px;font-size:11px;opacity:.7">' + pUl() + ' from your ball</div>';
  }
  function animate(A) {
    var G = live(); if (!G) return; A.head = HEAD; ANIM = A; A.pre = sayPre(A); A.post = sayPost(A); A.said = ''; G.say = { pre: A.pre, post: A.post }; save(G); render();
    var h = A.h, from = { x: A.from.x, y: A.from.y }, t0 = performance.now(), trail = [];
    var dirTo = function (a, b) { var L = d2(a, b) || 1; return { x: (b.x - a.x) / L, y: (b.y - a.y) / L }; };
    var done = function () { if (!ANIM) return; ANIM = null; render(); };
    A.skip = done;
    if (A.kind === 'putt') {
      var end = A.end, D = d2(from, end), f = dirTo(from, h.pin), ms = Math.min(4200, 1100 + Math.sqrt(D) * 650), camPos = { x: from.x - f.x * 4.6 + f.y * 0.2, y: from.y - f.y * 4.6 - f.x * 0.2 };
      var cz = 1.7 + Math.min(0.8, D * 0.04), C = camAt(camPos, f, cz, Math.atan2(cz, 4.6 + Math.min(6, D * 0.5)) * 0.95);
      var SW = Math.min(1100, 650 + D * 25), hitAt = SW * 0.62;
      var step = function (now) { if (!ANIM) return; var go = frame(now); if (go) requestAnimationFrame(step); else setTimeout(done, 900); };
      var frame = function (now) { A.last = now; var cv = document.getElementById('gmCam'); if (!cv) return true; var ctx = cv.getContext('2d'); ctx.setTransform(cv.width / CW, 0, 0, cv.height / CH, 0, 0);
        var el = now - t0, t = Math.max(0, Math.min(1, (el - hitAt) / ms)), e = 1 - Math.pow(1 - t, 2), p = { x: from.x + (end.x - from.x) * e, y: from.y + (end.y - from.y) * e, z: 0.02 };
        if (A.out === 'holed' && t > 0.97) p.z = -0.06 * (t - 0.97) / 0.03;
        // the stroke: back slowly, through to the ball, hold the finish
        var bs = Math.min(1, 0.25 + D * 0.05), u = el / SW, sw = u < 0.45 ? bs * Math.sin(u / 0.45 * Math.PI / 2) : u < 0.62 ? bs * Math.cos((u - 0.45) / 0.17 * Math.PI / 2) : -Math.min(bs * 0.9, (u - 0.62) / 0.2 * bs * 0.9);
        scene(ctx, C, h, true); drawPutter(ctx, C, from, f, sw); if (!(A.out === 'holed' && t >= 1)) drawBall(ctx, C, p); talk(t < 0.75 ? A.pre : A.post);
        return t < 1;
      };
      A.redraw = function () { if (A.last) frame(A.last); }; requestAnimationFrame(step); return;
    }
    var land = A.land || A.end, end2 = A.end, carry = d2(from, land), aimF = dirTo(from, A.aim || land), apex = apexOf(A, carry);
    var flyMs = A.short === 'Chip' ? 1100 : Math.min(3600, 1400 + carry * 9), rollD = d2(land, end2), rollMs = A.out === 'water' ? 1300 : Math.max(700, Math.min(2600, 600 + rollD * 70));
    var C1 = camAt({ x: from.x - aimF.x * 7, y: from.y - aimF.y * 7 }, aimF, 1.7, Math.atan2(1.7, Math.max(30, carry)) * 0.9);
    var rf = rollD > 0.5 ? dirTo(land, end2) : dirTo(from, land), back = Math.min(26, 8 + carry * 0.12), C2 = camAt({ x: land.x - rf.x * back, y: land.y - rf.y * back }, rf, Math.max(2.5, back * 0.22), Math.atan2(Math.max(2.5, back * 0.22), back + rollD * 0.5) * 0.95);
    var mix = function (a, b, t) { var cp = a.cp + (b.cp - a.cp) * t, sp = a.sp + (b.sp - a.sp) * t, n = Math.hypot(cp, sp), fx = a.fx + (b.fx - a.fx) * t, fy = a.fy + (b.fy - a.fy) * t, m = Math.hypot(fx, fy) || 1;
      return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t, fx: fx / m, fy: fy / m, cp: cp / n, sp: sp / n }; };
    var step2 = function (now) { if (!ANIM) return; if (frame2(now, true)) requestAnimationFrame(step2); else setTimeout(done, 1000); };
    var frame2 = function (now, live1) {
      A.last = now; var cv = document.getElementById('gmCam'); if (!cv) return true; var ctx = cv.getContext('2d'); ctx.setTransform(cv.width / CW, 0, 0, cv.height / CH, 0, 0);
      var el = now - t0, C, p, ph;
      if (el < flyMs) { var t = el / flyMs, tt = t; var bow = -(A.cv || 0) * carry * 4 * tt * (1 - tt), rx = (land.y - from.y) / (carry || 1), ry = -(land.x - from.x) / (carry || 1);
        p = { x: from.x + (land.x - from.x) * tt + rx * bow, y: from.y + (land.y - from.y) * tt + ry * bow, z: apex * 4 * tt * (1 - tt) * (1 + 0.25 * (1 - tt)) }; if (live1) { trail.push(p); if (trail.length > 60) trail.shift(); }
        C = el > flyMs * 0.55 && carry > 40 ? mix(C1, C2, Math.min(1, (el - flyMs * 0.55) / (flyMs * 0.45)) * 0.35) : C1; ph = 'fly'; }
      else { var u = Math.min(1, (el - flyMs) / rollMs), cm = Math.min(1, (el - flyMs) / 600); C = mix(mix(C1, C2, 0.35), C2, 1 - Math.pow(1 - cm, 2)); ph = 'roll';
        if (A.out === 'water') p = { x: land.x, y: land.y, z: -1 };
        else { var b1 = Math.min(1, u / 0.25), hop = rollD > 1 ? (u < 0.25 ? Math.sin(b1 * Math.PI) * Math.min(2.2, apex * 0.05) : u < 0.4 ? Math.sin((u - 0.25) / 0.15 * Math.PI) * Math.min(0.6, apex * 0.015) : 0) : 0;
          var e2 = u < 0.4 ? u * 0.55 : 0.22 + (1 - Math.pow(1 - (u - 0.4) / 0.6, 2)) * 0.78; if (rollD <= 1) e2 = Math.min(1, u * 1.5);
          p = { x: land.x + (end2.x - land.x) * e2, y: land.y + (end2.y - land.y) * e2, z: hop };
          if (A.out === 'holed' && u > 0.95) p.z = -0.06; } }
      scene(ctx, C, h, false);
      if (ph === 'fly' || el < flyMs + 500) drawGolfer(ctx, C, from, aimF, el > 180);
      if (A.out === 'water' && ph === 'roll') splash(ctx, C, land, Math.min(1, (el - flyMs) / rollMs)); else if (!(A.out === 'holed' && ph === 'roll' && u >= 1)) drawBall(ctx, C, p, ph === 'fly' ? trail : null);
      talk(ph === 'fly' && el < flyMs * 0.85 ? A.pre : A.post);
      return el < flyMs + rollMs;
    };
    A.redraw = function () { if (A.last) frame2(A.last, false); }; requestAnimationFrame(step2);
  }
  function talk(line) { var b = document.getElementById('gmSay'); if (b && b.dataset.l !== line) { b.dataset.l = line; b.textContent = '“' + line + '”'; } }
  ACT.gmSkip = function () { if (ANIM && ANIM.skip) ANIM.skip(); };

  /* ---------------- screens ---------------- */
  /* Game Handicap: World Handicap method on finished game rounds. Each hole is capped at net double bogey,
     the differential uses the course rating and slope, and the best 8 of the last 20 are averaged (fewer rounds use the WHS table). Needs 3 rounds. */
  function gameDiff(g) { if (!g || !Array.isArray(g.holes) || g.holes.length !== 18 || g.holes.some(function (x) { return !x; })) return null;
    var c = (typeof S !== 'undefined' && S.courses && g.courseId && S.courses[g.courseId]) || {}, par = (g.par || []).map(Number), si = (g.si || []).map(Number);
    var rating = num(g.rating) != null ? num(g.rating) : num(c.rating) != null ? num(c.rating) : par.reduce(function (a, b) { return a + b; }, 0), slope = num(g.slope) || num(c.slope) || 113;
    var ags = g.holes.reduce(function (a, x, i) { var st = strokesOn(num(g.ch) || 0, si[i]); return a + Math.min(x.g, par[i] + 2 + st); }, 0);
    return { d: Math.round(113 / slope * (ags - rating) * 10) / 10, date: g.date, ags: ags }; }
  function gameHcp() { var ds = games().map(gameDiff).filter(Boolean); var hi = typeof whsIndex === 'function' ? whsIndex(ds) : null; return { hi: hi, n: ds.length, need: Math.max(0, 3 - ds.length) }; }
  /* Shown in the banner: blends your real handicap with your game rounds until there are 20 of them. */
  function gameHcpBlend() { var ds = games().map(gameDiff).filter(Boolean), n = Math.min(ds.length, 20), sk = {}; try { sk = skill(); } catch (e) {}
    var real = sk.hi != null ? sk.hi : (sk.h != null ? Math.round(sk.h * 10) / 10 : null), gh = gameHcp().hi;
    var g = gh != null ? gh : n ? ds.slice(0, n).reduce(function (a, x) { return a + x.d; }, 0) / n : null;
    if (g == null) return { v: real, n: 0, real: real }; if (real == null || n >= 20) return { v: Math.round(g * 10) / 10, n: n, real: real };
    var w = n / 20; return { v: Math.round(((1 - w) * real + w * g) * 10) / 10, n: n, real: real, w: w }; }
  /* Game Handicap history, oldest first. Each game is scored off the Game Handicap you had going into it
     (your real handicap then, blended with the games before it: 5% game per game until 20). */
  function gameHistory() { var gs = games().slice().reverse(), out = [], prior = [];
    gs.forEach(function (g) { var real = num(g.realHi) != null ? num(g.realHi) : num(g.hi), n = Math.min(prior.length, 20), recent = prior.slice(-20).reverse();
      var gv = n >= 3 && typeof whsIndex === 'function' ? whsIndex(recent) : n ? recent.reduce(function (a, x) { return a + x.d; }, 0) / n : null;
      var v = gv == null ? real : real == null || n >= 20 ? gv : (1 - n / 20) * real + n / 20 * gv; v = v == null ? null : Math.round(v * 10) / 10;
      out.push({ g: g, before: v, real: real }); var d = gameDiff(v != null ? Object.assign({}, g, { ch: hcCh(g, v) }) : g); if (d) prior.push(d); });
    return out; }
  function hcCh(g, hi) { var c = (typeof S !== 'undefined' && S.courses && g.courseId && S.courses[g.courseId]) || {}; return courseHcp(hi, { par: (g.par || []).map(Number), si: g.si, rating: num(g.rating) != null ? num(g.rating) : num(c.rating), slope: num(g.slope) || num(c.slope) || 113 }); }
  /* Re-score saved games off the Game Handicap each was played with. Keeps the original real handicap as realHi. */
  var RESCORED = '';
  function rescoreGames() { var gs = games(), sig = gs.map(function (g) { return g.id + ':' + g.pts + ':' + g.ch; }).join('|'); if (!gs.length || sig === RESCORED) return 0; RESCORED = sig; var n = 0;
    gameHistory().forEach(function (x) { var g = x.g; if (x.before == null || !Array.isArray(g.holes)) return; var ch = hcCh(g, x.before);
      var holes = g.holes.map(function (h, i) { if (!h) return h; var st = strokesOn(ch, (g.si || [])[i]); return Object.assign({}, h, { pts: h.picked ? 0 : holePts(h.g, (g.par || [])[i], st) }); });
      var pts = holes.reduce(function (a, h) { return a + (h ? h.pts || 0 : 0); }, 0);
      if (g.ch === ch && g.hi === x.before && g.pts === pts) return;
      var rec = Object.assign({}, g, { realHi: x.real, hi: x.before, ch: ch, holes: holes, pts: pts }); delete rec.id; try { pput('games', g.id, rec); n++; } catch (e) {} });
    return n; }
  function hcpChart() { var H = gameHistory().filter(function (x) { return x.before != null; }); if (H.length < 2) return '';
    var now = gameHcpBlend().v, pts = H.map(function (x) { return x.before; }).concat(now != null ? [now] : []), real = H.map(function (x) { return x.real; }).concat([gameHcpBlend().real]);
    var all = pts.concat(real.filter(function (v) { return v != null; })), lo = Math.floor(Math.min.apply(null, all)) - 1, hi = Math.ceil(Math.max.apply(null, all)) + 1, W = 320, Ht = 140, pl = 28, pb = 18;
    var X = function (i) { return pl + i * (W - pl - 8) / Math.max(1, pts.length - 1); }, Y = function (v) { return 8 + (hi - v) * (Ht - pb - 8) / Math.max(1, hi - lo); };
    var path = function (arr, col, dash) { var d = ''; arr.forEach(function (v, i) { if (v == null) return; d += (d ? 'L' : 'M') + X(i).toFixed(1) + ' ' + Y(v).toFixed(1); }); return '<path d="' + d + '" fill="none" stroke="' + col + '" stroke-width="' + (dash ? 1.5 : 2.5) + '"' + (dash ? ' stroke-dasharray="4 3"' : '') + '/>'; };
    var grid = '', step = hi - lo > 12 ? 4 : 2; for (var v = Math.ceil(lo / step) * step; v <= hi; v += step) grid += '<line x1="' + pl + '" x2="' + (W - 4) + '" y1="' + Y(v) + '" y2="' + Y(v) + '" stroke="#e6e0d2"/><text x="' + (pl - 4) + '" y="' + (Y(v) + 4) + '" font-size="10" text-anchor="end" fill="#888">' + v + '</text>';
    var dots = pts.map(function (v, i) { return '<circle cx="' + X(i) + '" cy="' + Y(v) + '" r="3" fill="#b3261e"/>'; }).join('');
    return '<div class="sec-title">📈 Game Handicap history</div><div class="card"><svg viewBox="0 0 ' + W + ' ' + Ht + '" width="100%" style="display:block">' + grid + path(real, '#2e6b3a', true) + path(pts, '#b3261e') + dots +
      '<text x="' + pl + '" y="' + (Ht - 4) + '" font-size="10" fill="#888">1st game</text><text x="' + (W - 4) + '" y="' + (Ht - 4) + '" font-size="10" text-anchor="end" fill="#888">now</text></svg>' +
      '<div class="tiny muted" style="margin-top:4px"><span style="color:#b3261e">●━</span> Game Handicap going into each game &nbsp; <span style="color:#2e6b3a">┅</span> your real handicap. Lower is better.</div></div>'; }
  function games() { try { return pList('games').sort(function (a, b) { return String(b.date || '').localeCompare(String(a.date || '')) || (b.ts || 0) - (a.ts || 0); }); } catch (e) { return []; } }
  function homeView() {
    var G = live(), gs = games(), sk = skill();
    var h = '<div class="card" style="text-align:center"><div style="font-size:44px">🎮</div><h2 style="margin:4px 0">The Clubhouse Game</h2><p class="small muted" style="margin:0 0 12px">Play a real course as yourself. You choose the club and where to aim; your distances, handicap, form and tracked shots decide where it goes.</p>' +
      (G && !G.done ? '<button class="btn block" data-act="subView" data-k="pView" data-v="gplay">▶️ Carry on at ' + esc(G.course) + ' (hole ' + G.n + ')</button><button class="btn ghost block" style="margin-top:6px" data-act="gmQuit">✕ Abandon that game</button>' : '<button class="btn block" data-act="gmNew">⛳ Start a new game</button>') + '</div>';
    h += (function () { var GH = gameHcp(); return '<div class="card"><div style="display:flex;align-items:center;gap:12px"><div style="font-size:30px;font-weight:800;min-width:64px;text-align:center;color:#b3261e">' + (GH.hi != null ? GH.hi : '–') + '</div><div class="grow"><b>🎮 Game Handicap</b><div class="small muted">' +
      (function () { var B = gameHcpBlend(); return B.n < 20 && B.real != null && B.n ? 'Banner shows <b>' + B.v + '</b>: ' + Math.round(B.w * 100) + '% games, ' + (100 - Math.round(B.w * 100)) + '% your real ' + B.real + ' until you\'ve played 20. ' : ''; })() + (GH.hi != null ? 'From your ' + GH.n + ' finished game' + (GH.n === 1 ? '' : 's') + ', worked out like a real handicap: best ' + (GH.n >= 20 ? '8 of your last 20' : 'scores of your ' + GH.n) + ', each hole capped at net double bogey.' : 'Finish ' + GH.need + ' more game' + (GH.need === 1 ? '' : 's') + ' to get one. It\'s worked out like a real handicap, from your game rounds only.') + '</div></div></div>' + (function () { var B = gameHcpBlend(), r = B.real, g = GH.hi;
      if (r == null) return ''; var box = function (l, v, c) { return '<div style="flex:1;text-align:center;padding:6px 4px;border-radius:10px;background:var(--bg2,#f3efe4)"><div class="tiny muted">' + l + '</div><div style="font-size:22px;font-weight:800;color:' + c + '">' + (v != null ? v : '–') + '</div></div>'; };
      var diff = g != null ? Math.round((g - r) * 10) / 10 : null, say = diff == null ? 'Play ' + GH.need + ' more game' + (GH.need === 1 ? '' : 's') + ' to compare.' : Math.abs(diff) < 1 ? 'About the same: the game plays like your real golf.' : diff > 0 ? 'Your game handicap is ' + diff + ' higher: you score worse in the game than on the course.' : 'Your game handicap is ' + Math.abs(diff) + ' lower: you score better in the game than on the course.';
      return '<div style="display:flex;gap:8px;margin-top:10px">' + box('⛳ Real', r, 'var(--ink,#222)') + box('🎮 Game', g, '#b3261e') + box('Difference', diff == null ? null : (diff > 0 ? '+' : '') + diff, '#555') + '</div><div class="small" style="margin-top:6px">' + say + '</div>'; })() + '</div>'; })();
    h += '<div class="card"><h3 style="margin:0 0 6px">🏌️ Playing as ' + esc(nameOf(UI.me)) + '</h3><div class="small">Shots and points off your 🎮 Game Handicap <b>' + (function () { var B = gameHcpBlend(); return B.v != null ? B.v : Math.round(sk.h * 10) / 10; })() + '</b></div><div class="small muted" style="margin-top:2px">How well you hit it still comes from your real golf: ' + (Math.round(sk.h * 10) / 10) + ' (GA ' + (sk.hi != null ? sk.hi : '–') + (sk.form != null ? ', recent form ' + sk.form : '') + ')</div>' +
      (function () { var R = null; try { R = sgLatest(); } catch (e) {} return R ? '<div class="small" style="margin-top:6px">📈 Using your strokes gained from ' + esc(fmtDate(R.date) || R.date || '') + (R.ref != null ? ' (vs a ' + esc(String(R.ref)) + ' handicap)' : '') + ': each shot plays a bit better where you gain shots and worse where you lose them.</div>' : '<div class="tiny muted" style="margin-top:6px">Upload a strokes gained screenshot in Social › Virtual and the Game will use where you gain and lose shots.</div>'; })() + '<div class="tiny muted" style="margin-top:6px">' + clubs(sk).map(function (c) { return esc(c.c) + ' ' + pDu(c.d) + (c.est ? '*' : '') + (c.n ? '<sup>' + c.n + '</sup>' : '') + (c.w ? ' ±' + pDu(c.w / 2) : ''); }).join(' · ') + '</div><div class="tiny muted" style="margin-top:4px">These are your Expected distances from Social › My bag (* where you haven\'t set one, estimated from your handicap). Each blends your own distance with your logged 80th percentile shot (8 in 10 go shorter), from your last 50 with that club. With 5 logged shots it\'s 95% yours and 5% logged; with 50 it\'s half and half. The small number is how many logged shots count; ± is your left-right spread from a dispersion chart.</div></div>';
    try { if (rescoreGames()) { setTimeout(render, 50); } } catch (e) {}
    h += hcpChart();
    if (gs.length) h += '<div class="sec-title">Your games</div><div class="card flush list">' + gs.slice(0, 30).map(function (g) { var vp = (g.gross || 0) - (g.par || []).reduce(function (a, b) { return a + b; }, 0); return '<div class="item click" data-act="gmOpen" data-v="' + esc(g.id) + '"><div class="grow"><div class="name">' + esc(g.course) + '</div><div class="tiny muted">' + esc(g.date || '') + ' · ' + (g.fmt === 'stableford' ? 'Stableford' : 'Stroke play') + ' · ' + g.pts + ' pts · ' + (g.putts || 0) + ' putts' + (function () { var d = gameDiff(g); return d ? ' · played to ' + d.d : ''; })() + '</div></div><div style="font-weight:800;font-size:18px">' + g.gross + ' <span class="tiny muted">' + (vp > 0 ? '+' + vp : vp === 0 ? 'E' : vp) + '</span></div></div>'; }).join('') + '</div>';
    return h;
  }
  function startView() {
    var cs = []; try { cs = persCourses(); } catch (e) {}
    if (!cs.length) return '<div class="card"><h3>No courses yet</h3><p class="small muted">Add a course with its par and index for all 18 holes and it will show here.</p><button class="btn block" data-act="newCoursePick">＋ Add a course (scan the scorecard)</button></div>';
    var fv = []; try { fv = persFavCourses(); } catch (e) {}
    var top = UI.gmPick && cs.some(function (x) { return x[0] === UI.gmPick; }) ? UI.gmPick : (fv[0] || cs[0])[0];
    return '<div class="card"><div class="row" style="justify-content:space-between;align-items:center"><h3 style="margin:0">⛳ New game</h3><button class="chip" data-act="subView" data-k="pView" data-v="home">✕</button></div>' +
      '<form data-form="gmStart" style="margin-top:10px">' +
      (fv.length ? '<div class="tiny muted" style="margin:0 0 6px">⭐ Your favourites</div><div class="row" style="flex-wrap:wrap;gap:6px;margin-bottom:10px">' + fv.map(function (x) { return '<button type="button" class="chip' + (x[0] === top ? ' on' : '') + '" data-act="gmFav" data-v="' + esc(x[0]) + '">' + esc(S.courses[x[0]].name) + ' <span class="muted">× ' + x[1] + '</span></button>'; }).join('') + '</div>' : '') +
      (typeof courseSearchHtml === 'function' ? courseSearchHtml('pick') : '') +
      '<label class="f"><span>Course</span><select name="courseId" onchange="UI.gmPick=this.value;render()">' + cs.map(function (x) { return '<option value="' + esc(x[0]) + '"' + (x[0] === top ? ' selected' : '') + '>' + esc(x[1].name) + '</option>'; }).join('') + '</select></label>' +
      '<button type="button" class="btn sec block" data-act="newCoursePick" style="margin:-4px 0 12px">＋ Course not listed? Add a new course</button>' +
      '<div class="card" style="background:var(--bg2,#f3efe4);padding:10px 12px;margin:0 0 10px">' + (typeof startMapBox === 'function' ? startMapBox(top) : '') + '</div>' +
      '<label class="f"><span>Tees (optional)</span><input type="text" name="tee" placeholder="White"></label>' +
      (function () { var last = lsGet('game-fmt', 'stroke') === 'stableford' ? 'stableford' : 'stroke', op = function (v, l, sub) { return '<label class="chip' + (v === last ? ' on' : '') + '" style="flex:1;justify-content:center;cursor:pointer"><input type="radio" name="fmt" value="' + v + '"' + (v === last ? ' checked' : '') + ' style="display:none" onchange="[...this.closest(\'.row\').children].forEach(l=>l.classList.toggle(\'on\',l.contains(this)))">' + l + '</label>'; };
        return '<div class="f"><span>Format</span><div class="row" style="gap:6px">' + op('stroke', '🏌️ Stroke play', 'Hole out every hole') + op('stableford', '⭐ Stableford', 'Pick up when no points are left') + '</div></div><p class="tiny muted" style="margin-top:-6px">Stroke play: hole out every hole. Stableford: pick up once no points are left. Either way you get your Stableford points and your score against par.</p>'; })() +
      '<button class="btn block"' + (UI.mapBusy === 'game' ? ' disabled' : '') + '>' + (UI.mapBusy === 'game' ? '📥 Downloading the map…' : '🏌️ Tee off') + '</button>' +
      '<p class="tiny muted" style="margin:8px 0 0">Holes that aren\'t on the online golf map are played as a plain hole of the right par.</p></form></div>';
  }
  var HEAD = '';
  function playView() {
    var G = live(); if (!G) return startView();
    var h = holeGeo(G, G.n), sk = skill(), tot = totals(G), toPin = d2(G.ball, h.pin), st = strokesOn(G.ch, G.si[G.n - 1]);
    var head = '<div class="card" style="padding:10px 12px;margin-bottom:8px"><div class="row" style="justify-content:space-between;align-items:center"><div><div style="font-weight:800;font-size:20px">Hole ' + G.n + ' <span class="muted" style="font-weight:600;font-size:15px">Par ' + h.par + ' · Index ' + G.si[G.n - 1] + (st ? ' · ' + (st > 0 ? '●'.repeat(Math.min(st, 3)) : '+' + (-st)) : '') + '</span></div><div class="tiny muted">' + esc(G.course) + ' · ' + (fmtOf(G) === 'stableford' ? '⭐ Stableford' : '🏌️ Stroke play') + '</div></div>' +
      '<div style="text-align:right" class="click" data-act="gmCard"><div style="font-weight:800;font-size:18px">' + (tot.n ? (tot.vp > 0 ? '+' + tot.vp : tot.vp === 0 ? 'E' : tot.vp) : 'E') + ' · ' + tot.p + ' pts</div><div class="tiny muted">After ' + tot.n + ' hole' + (tot.n === 1 ? '' : 's') + '</div></div></div>' +
      '<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap;align-items:center">' + (G.holeDone ? '<span class="pill" style="background:#f3e3e1;color:#7a1d16">Holed in ' + G.cur.g + '</span>' : '<span class="pill" style="background:#f3e3e1;color:#7a1d16">Shot ' + (G.cur.g + 1) + '</span><span class="pill" style="background:#eef3ea;color:#1d2420">' + LIE[G.lie] + '</span><span class="pill" style="background:#eef3ea;color:#1d2420">' + (G.lie === 'green' ? fd(toPin, 'putt') + ' to the hole' : fd(toPin) + ' to the pin') + '</span>') +
      '</div></div>' + (h.note ? '<div class="banner" style="margin:0 0 10px;font-size:14px">🗺️ ' + esc(h.note) + '</div>' : '');
    var first = esc(String(nameOf(UI.me) || 'You').split(' ')[0]);
    if (ANIM && ANIM.redraw) Promise.resolve().then(ANIM.redraw);
    if (ANIM) return (ANIM.head || head) + '<div style="position:relative;border-radius:14px;overflow:hidden;background:#7fb6e8" data-act="gmSkip"><canvas id="gmCam" width="' + CW * 2 + '" height="' + CH * 2 + '" style="display:block;width:100%;height:auto" aria-label="Shot camera"></canvas>' +
      '<div style="position:absolute;left:10px;right:10px;bottom:10px;background:rgba(255,255,255,.95);border-radius:14px;padding:8px 12px;box-shadow:0 2px 8px rgba(0,0,0,.2)"><div class="tiny muted" style="font-weight:700">💬 ' + first + '</div><div id="gmSay" class="small" style="font-weight:700;font-size:17px;color:#1d2420;min-height:22px"></div></div>' +
      '<div class="tiny" style="position:absolute;right:10px;top:8px;color:#fff;text-shadow:0 1px 2px rgba(0,0,0,.6)">Tap to skip</div></div>';
    var msg = (G.say && G.say.post ? '<div class="row" style="gap:8px;align-items:flex-start;margin:0 0 8px"><div style="font-size:22px">💬</div><div style="background:#fff;border:1px solid var(--line);border-radius:14px;padding:6px 10px;flex:1"><div class="tiny muted" style="font-weight:700">' + first + '</div><div class="small" style="font-weight:700">“' + esc(G.say.post) + '”</div></div></div>' : '') + (G.msg ? (G.holeDone && !G.done ? '<div class="row" style="gap:8px;align-items:stretch;margin:0 0 8px"><div class="banner" style="margin:0;flex:1;min-width:0">' + esc(G.msg) + '</div><button class="btn" data-act="gmNext" style="flex:none;white-space:nowrap;padding:8px 14px">Hole ' + (G.n + 1) + ' ›</button></div>' : '<div class="banner" style="margin:0 0 8px">' + esc(G.msg) + '</div>') : '');
    var ctl = '', topCtl = '';
    if (G.holeDone) ctl = G.done ? roastBox(G) + '<button class="btn block" data-act="subView" data-k="pView" data-v="gcard">🏁 Round finished: see your card</button>' : (G.msg ? '' : '<button class="btn block" data-act="gmNext">Next: hole ' + (G.n + 1) + ' ›</button>');
    else if (G.lie === 'green') { var skP = shotSkill(G, h, 'Putter', sk), p = makeChance(toPin, skP, puttBuckets()); ctl = sgNote(skP) + '<div class="small muted" style="margin:0 0 6px;text-align:center">About a <b>' + Math.round(p * 100) + '%</b> chance of holing this, on your putting.</div><button class="btn block" data-act="gmHit" data-v="Putter">⛳ Putt</button>'; }
    else if (onFringe(G, h) && (!G.club || G.club === 'Putter')) { if (!G.club) { G.club = 'Putter'; save(G); } var skF = shotSkill(G, h, 'Putter', sk), pf = makeChance(toPin, skF, puttBuckets()) * 0.7;
      ctl = '<div class="small muted" style="margin:0 0 6px;text-align:center">Just off the green, ' + fd(offEdge(h, G.ball), 'putt') + ' from the edge. Putting it: about a <b>' + Math.round(pf * 100) + '%</b> chance of holing from ' + fd(toPin, 'putt') + '.</div>' +
        fringePick('Putter') + '<button class="btn block" data-act="gmHit" data-v="Putter" style="background:#b3261e">⛳ Putt it</button>'; }
    else {
      var cs = clubs(sk), sug = suggest(h, G, sk), cur = G.club || sug;
      if (!G.club) { G.club = cur; save(G); }
      var sk2 = shotSkill(G, h, cur, sk), P = plan(G, h, cur, sk2), od = odds(G, h, P, sk2), close = toPin < 60;
      var so = shortOpts(G, h); if (onFringe(G, h)) so.unshift('Putter'); var SL = { Putter: '⛳ Putt it (just off the green)', Chip: '🟢 Chip (up to ' + pDu(35) + ')', Pitch: '⛳ Pitch (up to ' + pDu(80) + ')', Bunker: '🏖️ Bunker shot (up to ' + pDu(45) + ')', Trouble: '🌳 Get out of trouble (punch out, up to ' + pDu(90) + ')' };
      if (SHORT[cur] && so.indexOf(cur) < 0) { cur = sug; G.club = cur; save(G); sk2 = shotSkill(G, h, cur, sk); P = plan(G, h, cur, sk2); od = odds(G, h, P, sk2); }
      topCtl = (onFringe(G, h) && (cur === 'Chip' || cur === 'Pitch') ? fringePick(cur) : '') + '<label class="f" style="margin:0 0 6px"><span>Club or shot</span><select onchange="ACT.gmClub(this)" style="font-size:17px">' + (so.length ? '<optgroup label="Short shots">' + so.map(function (k) { return '<option value="' + k + '"' + (k === cur ? ' selected' : '') + '>' + SL[k] + (k === sug ? ' (suggested)' : '') + '</option>'; }).join('') + '</optgroup><optgroup label="Full shots">' : '') + cs.map(function (c) { return '<option value="' + esc(c.c) + '"' + (c.c === cur ? ' selected' : '') + '>' + esc(c.c) + ' · ' + pDu(c.d) + ' ' + pUl() + (c.c === sug ? ' (suggested)' : '') + '</option>'; }).join('') + (so.length ? '</optgroup>' : '') + '</select></label>' + '<button class="btn block" data-act="gmHit" data-v="' + esc(cur) + '" style="background:#b3261e;margin:0 0 10px">🏌️ ' + (SHORT[cur] ? ({ Chip: 'Chip it', Pitch: 'Pitch it', Bunker: 'Splash out', Trouble: 'Punch out' })[cur] : 'Hit ' + esc(cur)) + '</button>';
      ctl = sgNote(sk2) + '<div class="tiny muted" style="margin:0 0 6px">The white line is this shot: ' + esc(cur) + ' goes ' + fd(P.D) + (P.part ? ' (a part shot)' : P.D < P.full - 2 ? ' from here (' + fd(P.full) + ' normally, less from the ' + (G.lie === 'rough' ? 'rough' : G.lie === 'fbunker' || G.lie === 'gbunker' ? 'sand' : 'lie') + ')' : '') + '. Leaving out mishits, 60% of your shots finish in the yellow ring and 90% in the orange one.</div><div class="small" style="margin:0 0 6px">Slide the target left or right on the map, or tap a spot. ' + (P.part ? 'A part shot of ' + fd(P.D) + '. ' : '') + 'About <b>' + od.ok + '%</b> chance of ' + (close ? 'finishing close' : 'finding the fairway or green') + (od.haz ? ', <b>' + od.haz + '%</b> of trouble (sand, water or out of bounds)' : '') + '.</div>';
    }
    var putting = !topCtl && !G.holeDone && (G.lie === 'green' || (onFringe(G, h) && (!G.club || G.club === 'Putter')));
    // No points left on this hole: offer a pick-up next to the Hit or Putt button
    if (!G.holeDone && canPick(G, h)) { if (topCtl) topCtl = pickWrap(topCtl); else ctl = pickWrap(ctl); }
    function pickWrap(x) { return x.replace(/<button class="btn block" data-act="gmHit"([^>]*)>([\s\S]*?)<\/button>/, function (m, at, inner) { return '<div class="row" style="gap:6px;align-items:stretch;margin:0 0 10px"><button class="btn" data-act="gmHit"' + at.replace(/\s*style="[^"]*"/, '') + ' style="flex:1;background:#b3261e">' + inner + '</button><button class="btn sec" data-act="gmPickup" style="flex:none;white-space:nowrap">🤚 Pick up</button></div>'; }); }
    var card = '<button class="btn sec block" data-act="gmCard" style="margin-top:10px">📋 Scorecard</button>';
    HEAD = head; return head + msg + (topCtl ? '<div style="margin:0 0 10px">' + topCtl + ctl + '</div>' + draw(h, G, view(h, G), sk) : putting ? '<div style="margin:0 0 10px">' + ctl + '</div>' + draw(h, G, view(h, G), sk) : draw(h, G, view(h, G), sk) + '<div style="margin-top:10px">' + ctl + '</div>') + card;
  }
  function cardView(G) {
    var rb = roastBox(G || live()); return rb + cardView0(G);
  }
  function cardView0(G) {
    G = G || live(); if (!G) return '<div class="card empty"><div class="big">📋</div><p class="muted">No game in progress. Start one from Home.</p></div>';
    var tot = totals(G), vp = function (v) { return v > 0 ? '+' + v : v === 0 ? 'E' : String(v); };
    var mark = function (g, par) { if (g == null) return ''; var d = g - par, st = 'display:inline-block;min-width:22px;height:22px;line-height:20px;font-weight:800;';
      if (d <= -2) return '<span style="' + st + 'border:2px solid #b3261e;border-radius:50%;box-shadow:0 0 0 2px #fff,0 0 0 4px #b3261e">' + g + '</span>';
      if (d === -1) return '<span style="' + st + 'border:2px solid #b3261e;border-radius:50%">' + g + '</span>';
      if (d === 0) return '<span style="' + st + '">' + g + '</span>';
      if (d === 1) return '<span style="' + st + 'border:2px solid #2f6fd6">' + g + '</span>';
      return '<span style="' + st + 'border:2px solid #2f6fd6;box-shadow:0 0 0 2px #fff,0 0 0 4px #2f6fd6">' + g + '</span>'; };
    var td = 'padding:4px 1px;border-bottom:1px solid var(--line)';
    var half = function (a, b, name) {
      var rows = '', G2 = 0, P2 = 0, Pu = 0, Par = 0, played = 0;
      for (var i = a; i < b; i++) { var x = G.holes[i], st = strokesOn(G.ch, G.si[i]), now = !G.done && G.n === i + 1 && !x;
        Par += G.par[i]; if (x) { G2 += x.g; P2 += x.pts; Pu += x.putts || 0; played++; }
        rows += '<tr style="' + (now ? 'background:#fdecea' : '') + '"><td style="' + td + ';font-weight:700">' + (i + 1) + '' + '</td><td style="' + td + '">' + G.par[i] + '</td><td style="' + td + '" class="muted">' + G.si[i] + (st > 0 ? '<span style="font-size:9px;vertical-align:super">' + (st > 2 ? st + '●' : '●'.repeat(st)) + '</span>' : st < 0 ? '<span style="font-size:10px">+' + (-st) + '</span>' : '') + '</td><td style="' + td + '">' + (x && x.picked ? '<span title="Picked up">X' + x.g + '</span>' : mark(x ? x.g : null, G.par[i])) + '</td><td style="' + td + ';font-weight:700">' + (x ? x.pts : '') + '</td><td style="' + td + '">' + (x ? x.putts : '') + '</td><td style="' + td + '">' + (x && x.fw != null ? (x.fw ? '✅' : '·') : '') + '</td><td style="' + td + '">' + (x ? (x.gir ? '✅' : '·') : '') + '</td><td style="' + td + '">' + (x && x.pen ? '<span style="color:#b3261e;font-weight:700">' + x.pen + '</span>' : '') + '</td></tr>'; }
      rows += '<tr style="background:#f3e3e1;font-weight:800"><td style="padding:6px 2px">' + name + '</td><td>' + Par + '</td><td></td><td>' + (played ? G2 : '') + '</td><td>' + (played ? P2 : '') + '</td><td>' + (played ? Pu : '') + '</td><td colspan="3"></td></tr>';
      return rows; };
    var th = function (t) { return '<th style="text-transform:none;letter-spacing:0;padding:2px 0;font-size:11px;font-weight:700;color:var(--muted)">' + t + '</th>'; };
    var head = '<colgroup><col style="width:11%"><col style="width:10%"><col style="width:13%"><col style="width:15%"><col style="width:11%"><col style="width:11%"><col style="width:10%"><col style="width:10%"><col style="width:9%"></colgroup><tr>' + ['Hole', 'Par', 'SI', 'Score', 'Pts', 'Putts', 'FW', 'GIR', 'Pen'].map(th).join('') + '</tr>';
    return '<div class="card"><h3 style="margin:0 0 4px">📋 ' + esc(G.course) + '</h3><div class="tiny muted" style="margin-bottom:8px">' + esc(G.date || '') + ' · Handicap ' + G.hi + ' · ' + G.ch + ' shots</div>' +
      '<div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:10px"><span class="pill" style="background:#f3e3e1;color:#7a1d16">' + tot.g + ' (' + vp(tot.vp) + ')</span><span class="pill" style="background:#f3e3e1;color:#7a1d16">' + tot.p + ' pts</span><span class="pill" style="background:#f3e3e1;color:#7a1d16">' + tot.putts + ' putts</span><span class="pill" style="background:#eef3ea;color:#1d2420">Fairways ' + tot.fw + '/' + tot.fwN + '</span><span class="pill" style="background:#eef3ea;color:#1d2420">GIR ' + tot.gir + '/' + tot.n + '</span>' + (tot.pen ? '<span class="pill" style="background:#eef3ea;color:#1d2420">Penalties ' + tot.pen + '</span>' : '') + '</div>' +
      '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse;text-align:center;font-size:14px;table-layout:fixed">' + head.replace('<tr>', '<thead><tr>').replace('</tr>', '</tr></thead>') + '<tbody>' + half(0, 9, 'Out') + '</tbody></table>' +
      '<table style="width:100%;border-collapse:collapse;text-align:center;font-size:14px;table-layout:fixed;margin-top:10px">' + head.replace('<tr>', '<thead><tr>').replace('</tr>', '</tr></thead>') + '<tbody>' + half(9, 18, 'In') + '</tbody></table></div>' +
      '<div class="tiny muted" style="margin-top:8px">Pink row = the hole you\'re on. ⭕ birdie · ◎ eagle or better · ◻️ bogey · double square, double bogey or worse · ● shots you get</div></div>';
  }

  /* ---------------- actions ---------------- */
  ACT.gmFav = function (el) { UI.gmPick = el.dataset.v; render(); };
  ACT.gmNew = function () { UI.pView = 'gplay'; lsSet(LIVE, null); window.scrollTo(0, 0); render(); };
  ACT.gmQuit = function () { askYes('Abandon this game? It won\'t be saved.', function () { lsSet(LIVE, null); UI.pView = 'home'; render(); }, 'Abandon'); };
  ACT.gmCard = function () { var G = live(); if (!G) return; openModal(mHead('📋 Scorecard') + cardView(G)); };
  ACT.gmOpen = function (el) { var g = (PS.games || {})[el.dataset.v]; if (!g) return; openModal(mHead('📋 Game card') + cardView(g)); };
  ACT.gmClub = function (el) { var G = live(); if (!G) return; G.club = el.value; G.aim = null; save(G); render(); };
  ACT.gmHit = function (el) { hit(el.dataset.v); };
  function fmtOf(G) { return G && G.fmt === 'stableford' ? 'stableford' : 'stroke'; } // games from before the choice were stroke play
  function canPick(G, h) { if (fmtOf(G) !== 'stableford') return false; var st = strokesOn(G.ch, G.si[h.n - 1]); return holePts(G.cur.g + 1, h.par, st) === 0; }
  ACT.gmPickup = function () {
    var G = live(); if (!G || G.holeDone) return; var h = holeGeo(G, G.n); if (!canPick(G, h)) return;
    var st = strokesOn(G.ch, G.si[h.n - 1]); G.cur.g = Math.max(G.cur.g + 1, h.par + st + 2); G.cur.picked = true; G.say = { post: 'Pocket it. Next.' };
    finishHole(G, h, null, '🤚'); window.scrollTo(0, 0); render();
  };
  ACT.gmNext = function () { var G = live(); if (!G || !G.holeDone) return; G.holeDone = false; G.msg = ''; G.say = null; newHole(G, G.n + 1); save(G); window.scrollTo(0, 0); render(); };
  /* Slide the target left or right: the aim swings round the ball at the same distance. */
  var DRAG = null;
  function svgX(e) { var svg = document.getElementById('gmMap'), r = svg.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width * W, y: (e.clientY - r.top) / r.height * H }; }
  function swing(deg) { // turn the aim round the ball by deg (screen, clockwise = right) and keep it
    var G = live(), g = document.getElementById('gmAimG'); if (!G || !g) return;
    var bx = +g.dataset.bx, by = +g.dataset.by, ax = +g.dataset.ax, ay = +g.dataset.ay, t = deg * RAD, c = Math.cos(t), sn = Math.sin(t);
    var nx = bx + (ax - bx) * c - (ay - by) * sn, ny = by + (ax - bx) * sn + (ay - by) * c, h = holeGeo(G, G.n), V = view(h, G);
    G.aim = V.back(nx, ny); save(G); render();
  }
  function aimDown(e) {
    var G = live(), g = document.getElementById('gmAimG'); if (!G || ANIM || G.holeDone || G.lie === 'green' || !g) return;
    var p = svgX(e); DRAG = { x0: p.x, deg: 0, moved: false, d: Math.max(20, +g.dataset.d), id: e.pointerId };
    var svg = document.getElementById('gmMap'); try { svg.setPointerCapture(e.pointerId); } catch (x) {}
    svg.onpointermove = function (ev) { if (!DRAG) return; var q = svgX(ev), dx = q.x - DRAG.x0; if (Math.abs(dx) > 4) DRAG.moved = true; if (!DRAG.moved) return;
      ev.preventDefault(); DRAG.deg = Math.max(-60, Math.min(60, dx / DRAG.d / RAD)); g.setAttribute('transform', 'rotate(' + DRAG.deg.toFixed(1) + ' ' + g.dataset.bx + ' ' + g.dataset.by + ')'); };
    svg.onpointerup = svg.onpointercancel = function () { svg.onpointermove = svg.onpointerup = svg.onpointercancel = null; var D = DRAG; DRAG = null; if (D && D.moved) { SKIPTAP = Date.now(); swing(D.deg); } };
  }
  var SKIPTAP = 0;
  ACT.gmNudge = function (el) { swing(+el.dataset.v); };
  // Just off the green: switch freely between putting, chipping and pitching
  function fringePick(cur) { var o = function (v, l) { return '<button type="button" class="chip' + (v === cur ? ' on' : '') + '" style="flex:1;justify-content:center" data-act="gmChipNot" data-v="' + v + '">' + l + '</button>'; }; return '<div class="row" style="gap:6px;margin:0 0 8px">' + o('Putter', '⛳ Putt') + o('Chip', '🟢 Chip') + o('Pitch', '⛳ Pitch') + '</div>'; }
  ACT.gmChipNot = function (el) { var G = live(); if (!G) return; G.club = el.dataset.v; G.aim = null; save(G); render(); };
  ACT.gmTap = function (el, e) {
    if (Date.now() - SKIPTAP < 400) return;
    var G = live(); if (!G || ANIM || G.holeDone || G.lie === 'green' || !e) return;
    var svg = document.getElementById('gmMap'), r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * W, y = (e.clientY - r.top) / r.height * H;
    var h = holeGeo(G, G.n), V = view(h, G); G.aim = V.back(x, y); save(G); render();
  };
  FORMS.gmStart = async function (fd) {
    var id = fd.get('courseId'), c = S.courses[id]; if (!c) return toast('Pick a course');
    var mp = fd.get('map');
    if (window.gpsMaps && (mp === 'new' || mp === 'again')) {
      if (UI.mapBusy) return; UI.mapBusy = 'game'; render();
      try { var r = await window.gpsMaps.download(id, c.name, String(fd.get('near') || '').trim()); toast('🗺️ Map saved: ' + r.holes + ' of 18 holes', 5000); }
      catch (e) { toast(((e && e.msg) || 'Couldn\'t download the map just now.') + ' Holes without a map are played as plain holes.', 7000); }
      UI.mapBusy = null;
    }
    var sk = skill(), GB = gameHcpBlend(), hi = GB.v != null ? GB.v : sk.hi != null ? sk.hi : Math.round(sk.h * 10) / 10, rd = { par: c.par.map(Number), si: c.si.map(Number), rating: num(c.rating), slope: num(c.slope) || 113 };
    var G = { v: 1, id: newId(), courseId: id, course: c.name, tee: String(fd.get('tee') || '').trim(), date: todayStr(), hi: hi, ch: courseHcp(hi, rd), rating: rd.rating, slope: rd.slope, par: rd.par, si: rd.si, holes: Array(18).fill(null), ts: Date.now(), pins: pinSheet(), fmt: fd.get('fmt') === 'stableford' ? 'stableford' : 'stroke' };
    lsSet('game-fmt', G.fmt);
    newHole(G, 1); save(G); UI.pView = 'gplay'; window.scrollTo(0, 0); render();
  };

  /* ---------------- the red app's banner and bottom bar ---------------- */
  var TABS = [['home', '🏠', 'Home'], ['gplay', '⛳', 'Play'], ['gcard', '📋', 'Card']];
  window.GAME = { aimDown: aimDown,
    tab: function () { return TABS.some(function (t) { return t[0] === UI.pView; }) ? UI.pView : 'home'; },
    view: function () {
      try { persLoad(); } catch (e) {}
      if (MODE === 'live' && !(UI.me && S.players[UI.me])) return '<div class="card empty"><div class="big">🎮</div><h2>Who are you?</h2><p class="muted">Pick your golfer: you always play as yourself.</p><button class="btn block" data-act="pickMe">👤 Pick my golfer</button></div>';
      var v = this.tab(); return v === 'gplay' ? playView() : v === 'gcard' ? cardView() : homeView();
    },
    chrome: function () {
      document.body.classList.remove('chat'); document.body.classList.add('haslogo');
      var cl = $('#complogo'), ch = '<div role="img" aria-label="Preview Game" style="width:78px;height:78px;border-radius:12px;background:linear-gradient(160deg,#e0483d,#8e1a13);box-shadow:0 2px 6px rgba(0,0,0,.35);display:flex;flex-direction:column;align-items:center;justify-content:center;color:#fff;font-weight:800;text-align:center;text-shadow:0 1px 2px rgba(0,0,0,.3);line-height:1.05">' +
        '<span style="font-size:26px;line-height:1">🎮</span><span style="font-size:12px;letter-spacing:.05em;margin-top:4px">PREVIEW</span><span style="font-size:12px;letter-spacing:.05em">GAME</span></div>'; if (cl.dataset.h !== ch) { cl.innerHTML = ch; cl.dataset.h = ch; }
      ['#mename', '#hdrow2', '#mepill'].forEach(function (q) { var el = $(q); if (el && el.innerHTML) el.innerHTML = ''; });
      var me = UI.me && S.players[UI.me], n = games().length, G = live();
      var h = '<div class="ownhd"><span class="compttl" style="font-size:16.5px;font-weight:800;letter-spacing:.08em;text-transform:uppercase">The Game</span><span class="tiny" style="opacity:.95">' + (me ? '<b>' + esc(nameOf(UI.me)) + '</b><br>' + (function () { var B = gameHcpBlend(); return B.v != null ? '🎮 Game Handicap <b>' + B.v + '</b> · ' : ''; })() + n + ' game' + (n === 1 ? '' : 's') + ' played' + (G && !G.done ? ' · on hole ' + G.n + ' at ' + esc(G.course) : '') : (typeof MY_EMAIL !== 'undefined' && MY_EMAIL ? esc(MY_EMAIL) : '')) + '</span></div>';
      if ($('#sub').dataset.h !== h) { $('#sub').innerHTML = h; $('#sub').dataset.h = h; }
      var v = this.tab(), nv = TABS.map(function (t) { return '<button class="' + (v === t[0] ? 'on' : '') + '" data-act="subView" data-k="pView" data-v="' + t[0] + '"><span class="ic">' + t[1] + '</span>' + t[2] + '</button>'; }).join('') +
        '<button data-act="gmSocial"><span class="ic"><img src="personal/logo.png" alt="" width="28" height="28" style="width:28px;height:28px;border-radius:7px;display:block"></span>Social</button>' +
        '<button data-act="goGreen"><span class="ic"><img src="logo.png" alt="" width="28" height="28" style="width:28px;height:28px;border-radius:7px;display:block"></span>Clubhouse</button>';
      if ($('#nav').dataset.h !== nv) { $('#nav').innerHTML = nv; $('#nav').dataset.h = nv; }
    }
  };
  ACT.gmSocial = function () { location.href = new URL('personal/', document.baseURI).href; };
  // For tests
  window.GAME._ = { gameHistory: gameHistory, rescoreGames: rescoreGames, gameHcpBlend: gameHcpBlend, parFits: parFits, gameHcp: gameHcp, gameDiff: gameDiff, view: view, lieAt: lieAt, clubKind: clubKind, sayPost: sayPost, shotSkill: shotSkill, holeGeo: holeGeo, lieAt: lieAt, makeChance: makeChance, skill: skill, clubs: clubs, plan: plan, spread: spread, strike: strike, odds: odds, totals: totals, live: live };
})();
