/*
  gps.js: live distances on the course (the GPS tab next to the scorecard).

  Course maps come from OpenStreetMap (free, no key) via the Overpass API:
  golf=hole lines (tee to green, numbered with ref), golf=green, golf=bunker,
  water and fairways. The phone's GPS gives your position. Distances are in
  metres: front, centre and back of the green, plus bunkers and water ahead
  (reach and carry). Tap the drawing for a target; "Measure a shot" for drives.
  If a course isn't mapped, "Save this green" records each green's centre on
  the course record, so everyone gets centre distances from then on.

  Uses the app's globals: S, UI, put, toast, schedule, esc.
*/
(function () {
  'use strict';
  var OVERPASS = 'https://overpass-api.de/api/interpreter';
  var RADIUS = 3000;            // metres around you to load the course
  var CACHE_DAYS = 30;
  var G = window.GPSS = { pos: null, watch: null, err: null, data: null, loading: false, loadErr: null, mark: null, target: null, lastDraw: 0, drawnAt: null, preview: null, checking: false, steady: false, saving: null, saveMs: 10000 };
  var NOMINATIM = 'https://nominatim.openstreetmap.org/search';

  /* ---------------- geometry (metres, small areas) ---------------- */
  var R = 6371000, rad = Math.PI / 180;
  function dist(a, b) {
    var dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    var x = Math.sin(dLat / 2) * Math.sin(dLat / 2) + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(x)));
  }
  function centroid(pts) {
    var q = pts.length > 2 && pts[0].lat === pts[pts.length - 1].lat && pts[0].lon === pts[pts.length - 1].lon ? pts.slice(0, -1) : pts;
    var la = 0, lo = 0; q.forEach(function (p) { la += p.lat; lo += p.lon; }); return { lat: la / q.length, lon: lo / q.length };
  }
  // Points every couple of metres around a shape's edge, so "nearest" means the nearest edge, not the nearest corner.
  function edgePoints(poly, o) {
    var out = [];
    for (var i = 0; i < poly.length; i++) {
      var a = xy(poly[i], o), b = xy(poly[(i + 1) % poly.length], o), L = Math.hypot(b.x - a.x, b.y - a.y), k = Math.max(1, Math.ceil(L / 2));
      for (var j = 0; j < k; j++) out.push({ x: a.x + (b.x - a.x) * j / k, y: a.y + (b.y - a.y) * j / k });
    }
    return out;
  }
  // A hazard measured from you along your line to the green: reach (nearest edge) and carry (far side,
  // along the line). Hazards behind you, or well off your line, are left out.
  function hazardDistances(poly, pos, centre) {
    var g = xy(centre, pos), L = Math.hypot(g.x, g.y) || 1, ux = g.x / L, uy = g.y / L;
    var pts = edgePoints(poly, pos), reach = Infinity, carry = -Infinity, ahead = false;
    pts.forEach(function (p) {
      var along = p.x * ux + p.y * uy, side = Math.abs(p.x * uy - p.y * ux);
      if (along > 3) ahead = true;
      var d = Math.hypot(p.x, p.y);
      if (along > 0 && d < reach) reach = d;
      if (side <= 25 && along > carry) carry = along;
    });
    if (!ahead || reach === Infinity) return null;
    if (carry === -Infinity) carry = Math.max.apply(null, pts.map(function (p) { return Math.hypot(p.x, p.y); }));
    return { reach: reach, carry: Math.max(carry, reach) };
  }
  function nearestDist(p, pts) { var m = Infinity; pts.forEach(function (q) { var d = dist(p, q); if (d < m) m = d; }); return m; }
  function farthestDist(p, pts) { var m = 0; pts.forEach(function (q) { var d = dist(p, q); if (d > m) m = d; }); return m; }
  // Distance from a point to a polyline (approximate, in metres).
  function toLine(p, line) {
    var best = Infinity;
    for (var i = 0; i < line.length - 1; i++) {
      var a = xy(line[i], p), b = xy(line[i + 1], p);
      var dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy, t = L ? Math.max(0, Math.min(1, -(a.x * dx + a.y * dy) / L)) : 0;
      var x = a.x + t * dx, y = a.y + t * dy, d = Math.sqrt(x * x + y * y);
      if (d < best) best = d;
    }
    return line.length === 1 ? dist(p, line[0]) : best;
  }
  // Local flat coordinates around an origin, in metres (x east, y north).
  function xy(p, o) { return { x: (p.lon - o.lon) * rad * R * Math.cos(o.lat * rad), y: (p.lat - o.lat) * rad * R }; }
  function unxy(v, o) { return { lat: o.lat + v.y / (rad * R), lon: o.lon + v.x / (rad * R * Math.cos(o.lat * rad)) }; }
  var m0 = function (n) { return Math.round(n); };
  // Shown in the person's longest-drive unit (More › Your units): metres or yards. Maths stays in metres.
  var isYd = function () { return typeof myUnit === 'function' && myUnit('ld') === 'yd'; };
  var du = function (n) { return Math.round(isYd() ? n / 0.9144 : n); };
  var ul = function () { return isYd() ? 'yd' : 'm'; };

  /* ---------------- position ---------------- */
  // GPS wobbles by a few metres from second to second. While you stand still, average the
  // last 10 seconds of readings (more accurate ones count for more). Walking resets it.
  var STEADY_MS = 10000, buf = [];
  function weightedMean(fixes) {
    var w = 0, la = 0, lo = 0, best = Infinity;
    fixes.forEach(function (f) { var a = Math.max(f.acc || 10, 1), k = 1 / (a * a); w += k; la += f.lat * k; lo += f.lon * k; if (a < best) best = a; });
    return { lat: la / w, lon: lo / w, acc: Math.max(1, best / Math.sqrt(fixes.length)) };
  }
  function steady(raw) {
    if (buf.length && dist(buf[buf.length - 1], raw) > Math.max(8, raw.acc)) buf = []; // you've moved on
    buf.push(raw);
    buf = buf.filter(function (f) { return raw.ts - f.ts <= STEADY_MS && dist(f, raw) <= Math.max(8, raw.acc); });
    if (buf.length < 3) { G.steady = false; return raw; }
    var m = weightedMean(buf);
    G.steady = true;
    return { lat: m.lat, lon: m.lon, acc: m.acc, ts: raw.ts, rawAcc: raw.acc };
  }
  window.gpsSteady = function (raw) { return steady(raw); };
  function startWatch() {
    if (G.sim) return;
    if (G.watch !== null || !('geolocation' in navigator)) { if (!('geolocation' in navigator)) G.err = 'This phone can\'t share its location.'; return; }
    G.watch = navigator.geolocation.watchPosition(function (p) {
      var raw = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, ts: Date.now() };
      if (G.saving) G.saving.fixes.push(raw);
      var np = steady(raw);
      var moved = !G.pos || dist(G.pos, np) >= 2;
      G.pos = np; G.err = null;
      loadIfNeeded();
      // Redraw at most every 2 seconds, and only if you've moved a couple of metres.
      if (moved && Date.now() - G.lastDraw > 2000) { G.lastDraw = Date.now(); if (typeof schedule === 'function') schedule(); }
    }, function (e) {
      G.err = e.code === 1 ? 'Location is turned off for the Clubhouse. Allow it in your phone\'s settings to see distances.' : 'Waiting for a GPS signal…';
      if (e.code === 1) { try { navigator.geolocation.clearWatch(G.watch); } catch (x) {} G.watch = null; }
      if (typeof schedule === 'function') schedule();
    }, { enableHighAccuracy: true, maximumAge: 2000, timeout: 20000 });
  }
  // Stop using GPS when you leave the GPS tab (saves battery).
  // Test rounds: a pretend position you move by hand, so a round can be tried away from the course.
  function simSet(p) {
    var moved = !G.pos || dist(G.pos, p) >= 1;
    G.pos = { lat: p.lat, lon: p.lon, acc: 4, rawAcc: 4, ts: Date.now(), sim: true }; G.err = null; G.steady = true;
    loadIfNeeded(); if (moved && typeof schedule === 'function') schedule();
  }
  function simHole(n) {
    if (!G.data || !G.pos) return null;
    var info = holeInfo(n, G.pos, G.data, null);
    return info.line ? info : null;
  }
  function simPointAt(info, d) {
    // The point on the hole's line that's closest to d metres from the green centre.
    var line = info.line, c = info.centre, best = line[0], be = Infinity;
    for (var i = 0; i < line.length - 1; i++) {
      var a = line[i], b = line[i + 1], k = Math.max(1, Math.ceil(dist(a, b) / 2));
      for (var j = 0; j <= k; j++) {
        var p = { lat: a.lat + (b.lat - a.lat) * j / k, lon: a.lon + (b.lon - a.lon) * j / k };
        var e = Math.abs(dist(p, c) - d); if (e < be) { be = e; best = p; }
      }
    }
    return best;
  }
  function simPlace(n, where) {
    var info = simHole(n);
    if (!info) { G.sim.pending = { n: n, where: where }; return false; }
    G.sim.pending = null; G.sim.n = n;
    var c = info.centre, p;
    if (where === 'tee') p = info.line[0];
    else if (where === 'green') p = c;
    else if (where === 'over') { var ln = info.line, A = ln[Math.max(0, ln.length - 2)], B = ln[ln.length - 1], dd = dist(A, B) || 1; p = { lat: c.lat + (B.lat - A.lat) * 18 / dd, lon: c.lon + (B.lon - A.lon) * 18 / dd }; }
    else if (where === 'stay') p = G.pos;
    else if (where === 'fwd') { var d0 = dist(G.pos, c); p = d0 <= 30 ? c : simPointAt(info, Math.max(0, d0 - 25)); }
    else p = simPointAt(info, +where || 0);
    simSet(p); return true;
  }
  window.gpsSim = {
    active: function () { return !!G.sim; },
    status: function () {
      if (!G.sim) return 'off';
      if (G.sim.err) return 'err';
      if (G.sim.finding || G.loading || (G.sim.pending && !G.data)) return 'finding';
      if (G.sim.pending) return 'nohole';
      return 'ok';
    },
    error: function () { return G.sim && G.sim.err; },
    on: function (name, near, n, id) {
      if (window.gpsStop) window.gpsStop();
      G.sim = { finding: true, pending: { n: n || 1, where: 'tee' } }; G.mark = null; G.target = null; G.data = null; G.pos = null;
      var dlm = id && window.gpsMaps.get(id);
      if (dlm) { G.sim.finding = false; G.data = dlm.data; simSet(dlm.data.center); simPlace(n || 1, 'tee'); return; }
      findCourse(name, near).then(function (pick) {
        if (!G.sim) return;
        if (!pick) { G.sim.err = 'Couldn\'t find ' + name + ' on the map, so the pretend GPS can\'t place you. You can still score the test round.'; return; }
        G.sim.finding = false; simSet({ lat: +pick.lat, lon: +pick.lon });
        var pend = G.sim.pending; if (pend && G.data) simPlace(pend.n, pend.where);
      }).catch(function () { if (G.sim) G.sim.err = 'Couldn\'t reach the map just now. Check your signal and try again.'; })
        .then(function () { if (G.sim) G.sim.finding = false; if (typeof schedule === 'function') schedule(); });
    },
    move: function (n, where) { if (!G.sim) return false; return simPlace(n, where); },
    off: function () { G.sim = null; G.pos = null; G.mark = null; G.target = null; },
    _place: simPlace, _set: simSet
  };
  window.gpsStop = function () { if (G.watch !== null) { try { navigator.geolocation.clearWatch(G.watch); } catch (x) {} G.watch = null; } };

  /* ---------------- course map (OpenStreetMap) ---------------- */
  function cacheKey(p) { return 'ch-osm:' + p.lat.toFixed(2) + ',' + p.lon.toFixed(2); }
  function loadIfNeeded() {
    if (!G.pos || G.loading) return;
    if (G.data && dist(G.data.center, G.pos) < 2000) return;
    var dl = savedNear(G.pos);
    if (dl) { G.data = dl; if (G.sim && G.sim.pending) setTimeout(function () { if (G.sim && G.sim.pending) simPlace(G.sim.pending.n, G.sim.pending.where); }, 0); return; }
    var key = cacheKey(G.pos);
    try {
      var c = JSON.parse(localStorage.getItem(key) || 'null');
      if (c && Date.now() - c.at < CACHE_DAYS * 864e5) { G.data = c.data; if (G.sim && G.sim.pending) setTimeout(function () { if (G.sim && G.sim.pending) simPlace(G.sim.pending.n, G.sim.pending.where); }, 0); return; }
    } catch (e) {}
    G.loading = true; G.loadErr = null;
    fetchMap(G.pos)
      .then(function (j) {
        G.data = parse(j, G.pos);
        try { localStorage.setItem(cacheKey(G.pos), JSON.stringify({ at: Date.now(), data: G.data })); } catch (e) {}
      })
      .catch(function () { G.loadErr = 'Couldn\'t load the course map. Check your signal; it will try again.'; setTimeout(function () { G.loadErr = null; }, 30000); })
      .then(function () { G.loading = false; if (G.sim && G.sim.pending && G.data) simPlace(G.sim.pending.n, G.sim.pending.where); if (typeof schedule === 'function') schedule(); });
  }
  function fetchMap(p) {
    var q = '[out:json][timeout:25];(' +
      'way["golf"="hole"](around:' + RADIUS + ',' + p.lat + ',' + p.lon + ');' +
      'way["golf"~"^(green|bunker|fairway|water_hazard|lateral_water_hazard)$"](around:' + RADIUS + ',' + p.lat + ',' + p.lon + ');' +
      'way["natural"="water"](around:' + RADIUS + ',' + p.lat + ',' + p.lon + ');' +
      'way["golf"="out_of_bounds"](around:' + RADIUS + ',' + p.lat + ',' + p.lon + ');' +
      'way["leisure"="golf_course"](around:' + RADIUS + ',' + p.lat + ',' + p.lon + ');' +
      ');out geom;';
    return fetch(OVERPASS, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } })
      .then(function (r) { if (!r.ok) throw new Error('map ' + r.status); return r.json(); });
  }
  window.gpsParse = parse;
  function parse(j, center) {
    var d = { center: { lat: center.lat, lon: center.lon }, holes: [], greens: [], bunkers: [], water: [], fairways: [], ob: [], bound: [] };
    (j.elements || []).forEach(function (el) {
      if (el.type !== 'way' || !el.geometry || !el.geometry.length) return;
      var pts = el.geometry.map(function (g) { return { lat: +g.lat.toFixed(6), lon: +g.lon.toFixed(6) }; });
      var t = el.tags || {};
      if (t.golf === 'hole') { var n = parseInt(t.ref, 10); if (n >= 1 && n <= 36) d.holes.push({ n: n, pts: pts, par: parseInt(t.par, 10) || null }); }
      else if (t.golf === 'green') d.greens.push(pts);
      else if (t.golf === 'bunker') d.bunkers.push(pts);
      else if (t.golf === 'fairway') d.fairways.push(pts);
      else if (t.golf === 'water_hazard' || t.golf === 'lateral_water_hazard' || t.natural === 'water') d.water.push(pts);
      else if (t.golf === 'out_of_bounds') d.ob.push(pts);
      else if (t.leisure === 'golf_course' && pts.length > 3 && pts[0].lat === pts[pts.length - 1].lat && pts[0].lon === pts[pts.length - 1].lon) d.bound.push(pts);
    });
    return d;
  }


  /* ---------------- downloaded course maps ----------------
     Saved on the phone per course, kept until removed, and used before any download on the day. */
  var MAPS_KEY = 'ch-osmc:';
  function mapsAll() {
    var out = [];
    try { for (var i = 0; i < localStorage.length; i++) { var k = localStorage.key(i); if (k && k.indexOf(MAPS_KEY) === 0) { var v = JSON.parse(localStorage.getItem(k) || 'null'); if (v && v.data) out.push(v); } } } catch (e) {}
    return out;
  }
  function savedNear(p) {
    var best = null, bd = 2500;
    mapsAll().forEach(function (m) { var d = dist(m.data.center, p); if (d < bd) { bd = d; best = m.data; } });
    return best;
  }
  function findCourse(raw, near) {
    // Course names in the app often carry tees or short forms ("Long Reef GC – White"): search on the tidy name.
    var td = tidyCourse(raw), name = td.name || String(raw || ''); near = near || td.place || '';
    var bare = String(name || '').replace(/\b(country club|golf club|golf course|golf links|golf resort)\b/ig, '').replace(/\s+/g, ' ').trim();
    var tries = [name + (near ? ' ' + near : ''), name, bare + ' golf' + (near ? ' ' + near : ''), bare + ' golf', bare + (near ? ' ' + near : '')].filter(function (x, i, a) { return x && x.trim() && a.indexOf(x) === i; });
    var search = function (i) {
      if (i >= tries.length) return Promise.resolve(null);
      var q = new URLSearchParams({ q: tries[i], format: 'jsonv2', limit: '10', countrycodes: 'au,nz' });
      return fetch(NOMINATIM + '?' + q).then(function (r) { return r.json(); }).then(function (res) {
        var golf = (res || []).filter(function (r) { return r.type === 'golf_course' || /golf/i.test((r.name || '') + ' ' + (r.display_name || '')); });
        golf.sort(function (a, b) { return (b.type === 'golf_course') - (a.type === 'golf_course'); });
        var pick = golf.filter(function (r) { return near && (r.display_name || '').toLowerCase().indexOf(near.toLowerCase()) >= 0; })[0] || golf[0];
        return pick || search(i + 1);
      });
    };
    return search(0);
  }
  window.gpsMaps = {
    get: function (id) { try { return JSON.parse(localStorage.getItem(MAPS_KEY + id) || 'null'); } catch (e) { return null; } },
    list: mapsAll,
    remove: function (id) { try { localStorage.removeItem(MAPS_KEY + id); } catch (e) {} },
    download: function (id, name, near) {
      return findCourse(name, near).then(function (pick) {
        if (!pick) throw { msg: 'Couldn\'t find ' + (tidyCourse(name).name || name) + ' on the online golf map. Check the suburb or town and try again.' };
        var c = { lat: +pick.lat, lon: +pick.lon };
        return fetchMap(c).then(function (j) {
          var d = parse(j, c);
          var mine = d.holes.filter(function (h) { return dist(c, h.pts[0]) < 1500 || dist(c, h.pts[h.pts.length - 1]) < 1500; });
          // Centre the saved map on this course's own holes, so it's found from anywhere on it.
          if (mine.length) { var la = 0, lo = 0; mine.forEach(function (h) { la += h.pts[0].lat; lo += h.pts[0].lon; }); d.center = { lat: la / mine.length, lon: lo / mine.length }; }
          var refs = {}; mine.forEach(function (h) { refs[h.n] = 1; });
          var greens = d.greens.filter(function (g) { return dist(c, centroid(g)) < 1500; }).length;
          var rec = { id: id, name: name, label: String(pick.name || pick.display_name || name).split(',')[0], at: Date.now(), holes: Object.keys(refs).length, greens: greens, data: d };
          if (!rec.holes && !greens) throw { msg: 'The map around ' + rec.label + ' has no holes or greens yet, so there\'s nothing to download.' };
          try { localStorage.setItem(MAPS_KEY + id, JSON.stringify(rec)); }
          catch (e) { throw { msg: 'Your phone is out of room for maps. Remove one you don\'t need and try again.' }; }
          if (G.data && dist(G.data.center, d.center) < 2500) G.data = d;
          return rec;
        });
      });
    }
  };

  /* ---------------- the hole you're on ---------------- */
  window.gpsHole = holeInfo;
  function holeInfo(n, pos, data, saved) {
    var out = { line: null, green: null, centre: null, hazards: [], source: null };
    var cands = (data && data.holes || []).filter(function (h) { return h.n === n; });
    if (cands.length) {
      // Several courses at one club can share hole numbers: take the one nearest you.
      cands.sort(function (a, b) { return nearestDist(pos, a.pts) - nearestDist(pos, b.pts); });
      out.line = cands[0].pts;
      var end = out.line[out.line.length - 1];
      var best = null, bd = 80;
      (data.greens || []).forEach(function (g) { var d = dist(end, centroid(g)); if (d < bd) { bd = d; best = g; } });
      out.green = best;
      out.centre = best ? centroid(best) : end;
      out.source = 'map';
    }
    if (!out.centre && saved) { out.centre = { lat: saved.lat, lon: saved.lon }; out.source = 'saved'; }
    if (out.line) {
      var toGreen = dist(pos, out.centre);
      var near = function (poly) { return poly.some(function (p) { return toLine(p, out.line) < 35; }); };
      [['Bunker', data.bunkers], ['Water', data.water]].forEach(function (pair) {
        (pair[1] || []).filter(near).forEach(function (poly) {
          var hd = hazardDistances(poly, pos, out.centre);
          if (hd && hd.reach < toGreen + 5) out.hazards.push({ kind: pair[0], reach: hd.reach, carry: hd.carry, poly: poly });
        });
      });
      out.hazards.sort(function (a, b) { return a.reach - b.reach; });
    }
    return out;
  }

  /* ---------------- drawing ---------------- */
  function drawHole(info, pos, n) {
    var W = 240, H = 560, pad = 26;
    var tee = info.line ? info.line[0] : pos;
    var green = info.centre;
    var o = tee;
    // Rotate so the hole runs up the screen (tee at the bottom, green at the top).
    var g = xy(green, o), ang = Math.atan2(g.x, g.y);
    var rot = function (p) { var v = xy(p, o), c = Math.cos(ang), s = Math.sin(ang); return { x: v.x * c - v.y * s, y: v.x * s + v.y * c }; };
    var pts = [].concat(info.line || [tee], info.green || [green], [green]);
    info.hazards.forEach(function (h) { pts = pts.concat(h.poly); });
    if (info.extraPts) pts = pts.concat(info.extraPts);
    if (G.liveShots && G.liveShots.n === n) G.liveShots.pts.forEach(function (p) { if (dist(p, green) < 900) pts.push(p); });
    if (pos && dist(pos, green) < 700) pts.push(pos);
    var rs = pts.map(rot), minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    rs.forEach(function (v) { minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x); minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y); });
    var spanX = Math.max(maxX - minX, 60), spanY = Math.max(maxY - minY, 120);
    var k = Math.min((W - 2 * pad) / spanX, (H - 2 * pad) / spanY);
    var cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
    var S = function (p) { var v = rot(p); return { x: W / 2 + (v.x - cx) * k, y: H / 2 - (v.y - cy) * k }; };
    // Remember the transform so a tap can be turned back into a spot on the course.
    G.drawnAt = { o: o, ang: ang, k: k, cx: cx, cy: cy, W: W, H: H, n: n };
    var poly = function (pp, fill, extra) { return '<polygon points="' + pp.map(function (p) { var s = S(p); return s.x.toFixed(1) + ',' + s.y.toFixed(1); }).join(' ') + '" fill="' + fill + '"' + (extra || '') + '/>'; };
    var svg = '<rect width="240" height="560" fill="#6f9a5c"/>';
    (G.data && G.data.fairways || []).forEach(function (f) { if (info.line && f.some(function (p) { return toLine(p, info.line) < 60; })) svg += poly(f, '#8fbf6e'); });
    info.hazards.forEach(function (h) { svg += poly(h.poly, h.kind === 'Water' ? '#4f8fc0' : '#ece3c4'); });
    if (info.green) svg += poly(info.green, '#a7d98a', ' stroke="#fff" stroke-width="2"');
    if (info.line) svg += '<polyline points="' + info.line.map(function (p) { var s = S(p); return s.x.toFixed(1) + ',' + s.y.toFixed(1); }).join(' ') + '" fill="none" stroke="rgba(255,255,255,.45)" stroke-width="2" stroke-dasharray="4 5"/>';
    var gC = S(green);
    svg += '<circle cx="' + gC.x.toFixed(1) + '" cy="' + gC.y.toFixed(1) + '" r="3" fill="#1d2420"/>';
    if (pos && dist(pos, green) < 700) {
      var me = S(pos), aim = G.target && G.target.n === n ? S(G.target) : gC;
      svg += '<line x1="' + me.x.toFixed(1) + '" y1="' + me.y.toFixed(1) + '" x2="' + aim.x.toFixed(1) + '" y2="' + aim.y.toFixed(1) + '" stroke="#fff" stroke-width="3"/><line x1="' + me.x.toFixed(1) + '" y1="' + me.y.toFixed(1) + '" x2="' + aim.x.toFixed(1) + '" y2="' + aim.y.toFixed(1) + '" stroke="#1d2420" stroke-width="1"/>';
      if (G.target && G.target.n === n) svg += '<line x1="' + aim.x.toFixed(1) + '" y1="' + aim.y.toFixed(1) + '" x2="' + gC.x.toFixed(1) + '" y2="' + gC.y.toFixed(1) + '" stroke="#fff" stroke-width="2" stroke-dasharray="3 4"/><circle cx="' + aim.x.toFixed(1) + '" cy="' + aim.y.toFixed(1) + '" r="10" fill="rgba(255,255,255,.3)" stroke="#fff" stroke-width="3"/>';
      if (G.target && G.target.n === n) {
        var lab = function (x, y, t, c) { return '<text x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" text-anchor="middle" font-size="24" font-weight="800" fill="' + c + '" stroke="#1d2420" stroke-width="4" paint-order="stroke" style="font-family:system-ui,sans-serif">' + t + '</text>'; };
        var mx1 = (me.x + aim.x) / 2, my1 = (me.y + aim.y) / 2, mx2 = (aim.x + gC.x) / 2, my2 = (aim.y + gC.y) / 2;
        var t1 = String(du(dist(pos, G.target))), t2 = du(dist(G.target, green)) + ' left';
        var sx = function (x, t) { var hw = t.length * 7.5 + 4; return Math.max(hw, Math.min(236 - hw, x)); };
        svg += lab(sx(mx1 - 14 - t1.length * 7, t1), my1 + 8, t1, '#fff');
        svg += lab(sx(mx2 - 14 - t2.length * 7, t2), my2 + 8, t2, '#ffe066');
      }
      if (G.liveShots && G.liveShots.n === n && G.liveShots.pts.length) {
        var lp = G.liveShots.pts.filter(function (p) { return dist(p, green) < 900; }).map(function (p) { var q = S(p); q.l = p.label; return q; });
        if (lp.length > 1) svg += '<polyline points="' + lp.map(function (q) { return q.x.toFixed(1) + ',' + q.y.toFixed(1); }).join(' ') + '" fill="none" stroke="#ffe066" stroke-width="2.5" stroke-dasharray="5 4"/>';
        lp.forEach(function (q) { svg += '<circle cx="' + q.x.toFixed(1) + '" cy="' + q.y.toFixed(1) + '" r="10" fill="#1d2420" stroke="#ffe066" stroke-width="2.5"/><text x="' + q.x.toFixed(1) + '" y="' + (q.y + 4.5).toFixed(1) + '" text-anchor="middle" font-size="13" font-weight="800" fill="#fff" style="font-family:Inter,system-ui,sans-serif">' + q.l + '</text>'; });
      }
      if (G.mark) { var mk = S(G.mark); svg += '<circle cx="' + mk.x.toFixed(1) + '" cy="' + mk.y.toFixed(1) + '" r="6" fill="#c49a3a" stroke="#fff" stroke-width="2"/>'; }
      svg += '<circle cx="' + me.x.toFixed(1) + '" cy="' + me.y.toFixed(1) + '" r="8" fill="#2f7fd6" stroke="#fff" stroke-width="3"/>';
    }
    return svg;
  }

  /* ---------------- the GPS tab ---------------- */
  // "Gold Creek CC (Canberra) – White" -> name "Gold Creek Country Club", place "Canberra".
  var TEES = /\b(blue|white|red|black|gold|yellow|green|silver|championship|members|forward|back)(\s+tees?)?\s*$/i;
  function tidyCourse(raw) {
    var s = String(raw || '').replace(/\s+[–—-]\s+.*$/, '').replace(/,.*$/, '');
    var place = (s.match(/\(([^)]+)\)/) || [])[1] || '';
    s = s.replace(/\([^)]*\)/g, ' ').replace(TEES, '').replace(/\bCC\b/, 'Country Club').replace(/\bGC\b/, 'Golf Club').replace(/\bG&CC\b/i, 'Golf & Country Club').replace(/\s+/g, ' ').trim();
    return { name: s, place: place.trim() };
  }
  window.gpsTidyCourse = tidyCourse;
  function courseName(rd) {
    var c = rd.courseId && S.courses[rd.courseId];
    return tidyCourse((c && c.name) || rd.courseName || '').name;
  }
  function coursePlace(t, rd) {
    var c = rd.courseId && S.courses[rd.courseId];
    return tidyCourse((c && c.name) || rd.courseName || '').place || (t && (t.weatherPlace || t.venue)) || '';
  }
  function checkCard(t, rd, n) {
    var p = G.preview, name = courseName(rd);
    if (G.checking) return '<div class="card small muted">🔎 Looking up ' + esc(name) + ' on the map…</div>';
    if (!p || p.for !== name) return '<button class="btn sec block" data-act="gpsCheck" data-c="' + esc(name) + '" data-v="' + esc(coursePlace(t, rd)) + '" style="margin-top:8px">🔎 Check ' + esc(name || 'this course') + '\'s map</button>';
    if (p.err) return '<div class="card small">' + esc(p.err) + '</div>';
    var full = p.holes >= 18 && p.greens >= 18, some = p.holes > 0;
    return '<div class="card small">' + (full ? '✅' : some ? '⚠️' : '❌') + ' <b>' + esc(p.label) + '</b>: ' + p.holes + ' numbered ' + (p.holes === 1 ? 'hole' : 'holes') + ', ' + p.greens + ' greens on the map. ' +
      (full ? 'Distances will work there.' : some ? 'Distances will work on the mapped holes. On the others, save each green when you get there.' : 'No holes are numbered, so save each green when you get there.') +
      (some ? ' <a href="#" data-act="gpsPreview">Preview the ' + ordinal(n) + ' from the tee ›</a>' : '') + '</div>';
  }
  /* Shot editor map: a hole with your shots drawn on it. Works anywhere (no GPS needed), from the
     course's downloaded map or one saved near the shots. A tap is turned back into a spot on the course. */
  window.gpsDataFor = function (courseId, near) {
    var m = courseId && window.gpsMaps && window.gpsMaps.get(courseId); if (m && m.data) return m.data;
    if (near) {
      var sv = savedNear(near); if (sv) return sv;
      try { var c = JSON.parse(localStorage.getItem(cacheKey(near)) || 'null'); if (c && c.data) return c.data; } catch (e) {}
    }
    if (G.data && (!near || !G.data.center || dist(G.data.center, near) < 3000)) return G.data;
    return null;
  };
  function projAt(d, p) { var v = xy(p, d.o), c = Math.cos(d.ang), s = Math.sin(d.ang); var rx = v.x * c - v.y * s, ry = v.x * s + v.y * c; return { x: d.W / 2 + (rx - d.cx) * d.k, y: d.H / 2 - (ry - d.cy) * d.k }; }
  window.gpsGreenOf = function (data, n, near) {
    try { var info = holeInfo(n, near, data); var c = info && info.source === 'map' ? info.centre : null; return c ? { lat: c.lat, lon: c.lon } : null; } catch (e) { return null; }
  };
  window.gpsTeeOf = function (data, n, near) {
    try { var c = (data && data.holes || []).filter(function (h) { return h.n === n && h.pts && h.pts.length; }); if (near && c.length > 1) c.sort(function (a, b) { return nearestDist(near, a.pts) - nearestDist(near, b.pts); }); var t = c.length ? c[0].pts[0] : null; return t ? { lat: t.lat, lon: t.lon } : null; } catch (e) { return null; }
  };
  window.gpsShotMap = function (data, n, pts, sel, here, zoom, focus) {
    zoom = Math.max(1, zoom || 1);
    if (!data || !(data.holes || []).some(function (h) { return h.n === n; })) return null;
    var placed = pts.filter(function (p) { return p.lat != null; });
    var ref = placed[0] || (data.holes.filter(function (h) { return h.n === n; })[0].pts[0]);
    var info = holeInfo(n, ref, data, null); if (!info.centre) return null;
    info.extraPts = placed.slice(); if (here) info.extraPts.push(here);
    var keep = G.drawnAt, svg = drawHole(info, null, n), d = G.drawnAt; G.drawnAt = keep; G.shotAt = d;
    var P = function (p) { return projAt(d, p); }, gC = P(info.centre);
    var line = placed.map(P); if (!placed.length || !placed[placed.length - 1].fin) line.push(gC);
    var z = 1 / Math.sqrt(zoom), vw = d.W / zoom, vh = d.H / zoom, F = focus ? P(focus) : { x: d.W / 2, y: d.H / 2 };
    var vb = { x: Math.max(0, Math.min(d.W - vw, F.x - vw / 2)), y: Math.max(0, Math.min(d.H - vh, F.y - vh / 2)), w: vw, h: vh }; d.vb = vb;
    var out = '';
    if (line.length > 1) out += '<polyline points="' + line.map(function (q) { return q.x.toFixed(1) + ',' + q.y.toFixed(1); }).join(' ') + '" fill="none" stroke="#fff" stroke-width="' + (2.5 * z).toFixed(2) + '" stroke-dasharray="' + (5 * z).toFixed(1) + ' ' + (4 * z).toFixed(1) + '" opacity=".9"/>';
    for (var k = 0; k < placed.length - 1; k++) {
      var a = P(placed[k]), b = P(placed[k + 1]), t = String(du(dist(placed[k], placed[k + 1])));
      out += '<text x="' + ((a.x + b.x) / 2 + 12 * z).toFixed(1) + '" y="' + ((a.y + b.y) / 2 + 6 * z).toFixed(1) + '" font-size="' + (18 * z).toFixed(1) + '" font-weight="800" fill="#fff" stroke="#1d2420" stroke-width="' + (4 * z).toFixed(1) + '" paint-order="stroke" style="font-family:system-ui,sans-serif">' + t + '</text>';
    }
    if (here) { var hq = P(here); out += '<circle cx="' + hq.x.toFixed(1) + '" cy="' + hq.y.toFixed(1) + '" r="' + (7 * z).toFixed(1) + '" fill="#2f7fd6" stroke="#fff" stroke-width="' + (3 * z).toFixed(1) + '"/>'; }
    pts.forEach(function (p) {
      if (p.lat == null) return; var q = P(p), on = p.k === sel;
      out += '<circle cx="' + q.x.toFixed(1) + '" cy="' + q.y.toFixed(1) + '" r="' + ((on ? 14 : 11) * z).toFixed(1) + '" fill="' + (on ? '#ffd23f' : p.k === 'end' ? '#ffffff' : '#1d2420') + '" stroke="#fff" stroke-width="' + (3 * z).toFixed(1) + '"/>' +
        '<text x="' + q.x.toFixed(1) + '" y="' + (q.y + 5 * z).toFixed(1) + '" text-anchor="middle" font-size="' + ((on ? 16 : 14) * z).toFixed(1) + '" font-weight="800" fill="' + (on ? '#1d2420' : '#fff') + '" style="font-family:system-ui,sans-serif">' + p.label + '</text>';
    });
    return '<div class="gpsm" data-act="seMapTap" style="height:min(52vh,460px);border-radius:12px"><svg viewBox="' + vb.x.toFixed(1) + ' ' + vb.y.toFixed(1) + ' ' + vb.w.toFixed(1) + ' ' + vb.h.toFixed(1) + '" preserveAspectRatio="xMidYMid meet" aria-label="Map of hole ' + n + ' with your shots">' + svg + out + '</svg></div>';
  };
  window.gpsView = function (t, rd, n) {
    // Preview: show a hole of the checked course from its tee, without being there.
    if (G.preview && G.preview.on && G.preview.data) {
      var ph = (G.preview.data.holes || []).filter(function (h) { return h.n === n; })[0];
      if (ph) return liveView(t, rd, n, { lat: ph.pts[0].lat, lon: ph.pts[0].lon, acc: 0, preview: true }, G.preview.data);
    }
    startWatch(); loadIfNeeded();
    return liveView(t, rd, n, G.pos, G.data);
  };
  function liveView(t, rd, n, POS, DATA) {
    var i = n - 1, course = rd.courseId && S.courses[rd.courseId];
    var saved = course && course.greens && course.greens[n];
    var head = '<div class="hole-head"><button data-act="hole" data-v="-1" aria-label="Previous hole">‹</button><div class="meta"><div class="hn">' + n + '</div>Par ' + ((rd.par || [])[i] || '–') + ' · Index ' + ((rd.si || [])[i] || '–') + '</div><button data-act="hole" data-v="1" aria-label="Next hole">›</button></div>';
    var back = '<button class="btn block" data-act="holeMode" data-v="card" style="margin-top:4px">📝 Back to the scorecard</button>';
    if (G.err && !POS) return head + '<div class="card small">' + esc(G.err) + '</div>' + back;
    if (!POS) return head + '<div class="card small muted">📍 Finding where you are… Allow location if your phone asks.</div>' + back;
    if (G.loading && !DATA) return head + '<div class="card small muted">🗺️ Loading the course map…</div>' + back;

    if (!POS.preview && (POS.rawAcc || POS.acc) > 400) return head + '<div class="card small">📍 Your phone is sharing only an <b>approximate</b> location, so distances would be way off. Turn on <b>Precise Location</b>: on iPhone, Settings › Privacy & Security › Location Services › Safari Websites (or Chrome) › Precise Location. On Android, allow <b>precise</b> location when asked.</div>' + checkCard(t, rd, n) + back;
    var info = holeInfo(n, POS, DATA, saved);
    G.ctx = { tripId: t && t.id, roundId: rd.id, n: n, tee: info.line ? info.line[0] : null };
    var ldHere = !POS.preview && typeof feat === 'function' && typeof compHole === 'function' && feat(t, 'ld') && compHole(t, rd, 'ld') === n - 1;
    var weak = POS.preview ? '<div class="tiny muted" style="padding:6px 10px 0;text-align:right">From the tee</div>' : POS.acc > 30 ? '<div class="tiny" style="color:var(--red);padding:6px 10px 0;text-align:right">Weak GPS (±' + du(POS.acc) + ' ' + ul() + ')</div>' : '<div class="tiny muted" style="padding:6px 10px 0;text-align:right">GPS ±' + du(POS.acc) + ' ' + ul() + (G.steady ? ' · steady' : '') + '</div>';
    var canSave = !POS.preview && course && (!info.centre || info.source === 'saved');
    var saveBtn = canSave && G.saving ? '<div class="card small muted" style="margin-top:8px">⏳ Saving the ' + ordinal(n) + ' green: stand still in the middle…</div>' : canSave ? '<button class="btn sec block" data-act="gpsSaveGreen" data-v="' + n + '" data-c="' + esc(rd.courseId) + '" style="margin-top:8px">📍 I\'m on the ' + ordinal(n) + ' green: save it</button>' : '';

    if (!info.centre) {
      return head + '<div class="card small">This hole isn\'t on the map here' + (G.loadErr ? ' (' + esc(G.loadErr) + ')' : '') + '. When you reach the green, stand in the middle and save it, so everyone gets distances to it from then on.</div>' + saveBtn + checkCard(t, rd, n) + back;
    }
    var far = dist(POS, info.centre) > 1500;
    if (far) return head + '<div class="card small muted">You\'re not at the course yet. Live distances appear when you\'re on the ' + ordinal(n) + ' hole.</div>' + checkCard(t, rd, n) + back;

    var rows = [];
    if (info.green) rows.push(['Back', du(farthestDist(POS, info.green))]);
    rows.push(['Centre', du(dist(POS, info.centre)), 1]);
    if (info.green) rows.push(['Front', du(Math.min.apply(null, edgePoints(info.green, POS).map(function (p) { return Math.hypot(p.x, p.y); })))]);
    info.hazards.slice(0, 3).forEach(function (h) { rows.push([h.kind + ' carry', du(h.carry)]); rows.push([h.kind, du(h.reach)]); });
    var big = du(dist(POS, info.centre)), bigLbl = 'to the centre';
    if (G.target && G.target.n === n) { big = du(dist(POS, G.target)); bigLbl = 'to target · leaves ' + du(dist(G.target, info.centre)) + ' ' + ul() + ' to the green'; }
    var shot = G.mark && G.mark.n === n && !POS.preview ? '<div class="gpsd hi"><div class="l">Shot</div><div class="v">' + du(dist(G.mark, POS)) + '</div></div>' : '';
    var h = head + '<div class="card flush gpsw"><div class="gpsl">' + shot + rows.map(function (r) { return '<div class="gpsd' + (r[2] ? ' hi' : '') + '"><div class="l">' + r[0] + '</div><div class="v">' + r[1] + '</div></div>'; }).join('') + weak + '</div>' +
      '<div class="gpsm" data-act="gpsTap"><svg viewBox="0 0 240 560" preserveAspectRatio="xMidYMid meet" aria-label="Map of hole ' + n + '">' + drawHole(info, POS, n) + '</svg>' +
      (G.target && G.target.n === n ? '' : '<div class="gpsbig">' + big + '</div>') +
      '<div class="gpsbtns">' +
      (G.target && G.target.n === n ? '<button data-act="gpsClear" aria-label="Clear target" style="background:#6b726c;color:#fff;font-size:18px">✕</button>' : '') + '</div>' +
      '<div class="gpstag">' + esc(bigLbl) + '</div></div></div>' +
      (POS.preview ? '<div class="banner" style="margin:0 0 8px">👀 Preview of ' + esc(G.preview.label) + ' from the ' + ordinal(n) + ' tee. <a href="#" data-act="gpsPreviewOff">Back to live</a></div>' : '') +
      '<p class="tiny muted" style="margin:0 4px 10px">Metres. Tap the hole to set a target.' + (info.source === 'saved' ? ' Distance is to the green\'s middle, saved by the group.' : ' Map from OpenStreetMap.') + '</p>';
    return h + saveBtn + back;
  };
  /* Longest-drive hole with shot tracking off: the one button, shown by the app at the top. */
  function shotButtons(n) {
    if (G.mark && G.mark.n === n) {
      return '<div style="margin:0 0 8px"><div class="row" style="gap:8px"><button class="btn" data-act="gpsAtBall" style="flex:1;min-width:0;font-size:17px;padding:12px;background:#0f6b40;border-color:#0f6b40;color:#fff">🚀 At my ball' + (G.pos ? ': ' + du(dist(G.mark, G.pos)) + ' ' + ul() + ' so far' : '') + '</button><button class="btn ghost" data-act="gpsCancelShot">Cancel</button></div>' +
        '<div class="tiny muted" style="margin-top:4px;text-align:center">Walk to your ball, then tap it. Your drive is saved as your longest drive.</div></div>';
    }
    return '<div style="margin:0 0 8px"><button class="btn block" data-act="gpsHit" style="font-size:17px;padding:12px;background:#0f6b40;border-color:#0f6b40;color:#fff">🚀 Longest drive: tap as you hit</button><div class="tiny muted" style="margin-top:4px;text-align:center">Then tap At my ball when you reach it, if it\'s on the fairway.</div></div>';
  }
  window.gpsShotButtons = function (n) { if (G.preview && G.preview.on) return ''; return shotButtons(n); };
  function ordinal(n) { var s = ['th', 'st', 'nd', 'rd'], v = n % 100; return n + (s[(v - 20) % 10] || s[v] || s[0]); }

  /* ---------------- buttons ---------------- */
  window.gpsActs = {
    gpsTap: function (el, e) {
      var d = G.drawnAt; if (!d || !e) return;
      var svg = el.querySelector('svg'); if (!svg) return;
      var r = svg.getBoundingClientRect();
      // The drawing keeps its shape (meet): work out where in the 240 x 560 box you tapped.
      var scale = Math.min(r.width / d.W, r.height / d.H), ox = r.left + (r.width - d.W * scale) / 2, oy = r.top + (r.height - d.H * scale) / 2;
      var sx = (e.clientX - ox) / scale, sy = (e.clientY - oy) / scale;
      if (sx < 0 || sy < 0 || sx > d.W || sy > d.H) return;
      var vx = (sx - d.W / 2) / d.k + d.cx, vy = -(sy - d.H / 2) / d.k + d.cy;
      var c = Math.cos(-d.ang), s = Math.sin(-d.ang);
      var p = unxy({ x: vx * c - vy * s, y: vx * s + vy * c }, d.o);
      G.target = { lat: p.lat, lon: p.lon, n: d.n };
      schedule();
    },
    gpsClear: function () { G.target = null; schedule(); },
    seMapTap: function (el, e) {
      var d = G.shotAt; if (!d || !e) return;
      var svg = el.querySelector('svg'); if (!svg) return;
      var r = svg.getBoundingClientRect(), vb = d.vb || { x: 0, y: 0, w: d.W, h: d.H };
      var scale = Math.min(r.width / vb.w, r.height / vb.h), ox = r.left + (r.width - vb.w * scale) / 2, oy = r.top + (r.height - vb.h * scale) / 2;
      var sx = vb.x + (e.clientX - ox) / scale, sy = vb.y + (e.clientY - oy) / scale;
      if (sx < vb.x || sy < vb.y || sx > vb.x + vb.w || sy > vb.y + vb.h) return;
      var vx = (sx - d.W / 2) / d.k + d.cx, vy = -(sy - d.H / 2) / d.k + d.cy;
      var c = Math.cos(-d.ang), s = Math.sin(-d.ang);
      var p = unxy({ x: vx * c - vy * s, y: vx * s + vy * c }, d.o);
      if (typeof window.seMapPlaced === 'function') window.seMapPlaced({ lat: p.lat, lon: p.lon, n: d.n });
    },
    gpsCheck: function (el) {
      var name = el.dataset.c, near = el.dataset.v || '';
      if (!name) return;
      G.checking = true; schedule();
      var bare = name.replace(/\b(country club|golf club|golf course|golf links|golf resort)\b/ig, '').replace(/\s+/g, ' ').trim();
      var tries = [name + (near ? ' ' + near : ''), name, bare + ' golf' + (near ? ' ' + near : '')].filter(function (x, i, a) { return x.trim() && a.indexOf(x) === i; });
      var search = function (i) {
        if (i >= tries.length) return Promise.resolve(null);
        var q = new URLSearchParams({ q: tries[i], format: 'jsonv2', limit: '8', countrycodes: 'au,nz' });
        return fetch(NOMINATIM + '?' + q).then(function (r) { return r.json(); }).then(function (res) {
          var golf = (res || []).filter(function (r) { return r.type === 'golf_course' || /golf/i.test((r.name || '') + ' ' + (r.display_name || '')); });
          var pick = golf.filter(function (r) { return near && (r.display_name || '').toLowerCase().indexOf(near.toLowerCase()) >= 0; })[0] || golf[0];
          return pick || search(i + 1);
        });
      };
      search(0).then(function (pick) {
        if (!pick) throw { msg: 'Couldn\'t find ' + name + (near ? ' near ' + near : '') + ' on OpenStreetMap. You can still save each green on the day.' };
        var c = { lat: +pick.lat, lon: +pick.lon };
        return fetchMap(c).then(function (j) {
          var d = parse(j, c);
          // Only count holes and greens within about 1.5 km of the club.
          d.holes = d.holes.filter(function (h) { return dist(c, h.pts[0]) < 1500 || dist(c, h.pts[h.pts.length - 1]) < 1500; });
          d.greens = d.greens.filter(function (g) { return dist(c, centroid(g)) < 1500; });
          var refs = {}; d.holes.forEach(function (h) { refs[h.n] = 1; });
          G.preview = { for: name, label: String(pick.name || pick.display_name || name).split(',')[0], data: d, holes: Object.keys(refs).length, greens: d.greens.length, on: false };
        });
      }).catch(function (e) { G.preview = { for: name, err: (e && e.msg) || 'Couldn\'t check the map just now. Try again in a minute.' }; })
        .then(function () { G.checking = false; schedule(); });
    },
    gpsPreview: function () { if (G.preview) { G.preview.on = true; G.target = null; schedule(); } },
    gpsPreviewOff: function () { if (G.preview) { G.preview.on = false; G.target = null; schedule(); } },
    gpsHit: function () {
      if (!G.pos || !G.ctx) return toast('Waiting for a GPS signal…');
      var c = G.ctx;
      G.mark = { lat: G.pos.lat, lon: G.pos.lon, n: c.n, tripId: c.tripId, roundId: c.roundId, fromTee: !c.tee || dist(G.pos, c.tee) <= 40 };
      toast('Marked. Walk to your ball, then tap At my ball.');
      schedule();
    },
    gpsCancelShot: function () { G.mark = null; schedule(); },
    gpsAtBall: function () {
      var m = G.mark; if (!m || !G.pos) return;
      var d = m0(dist(m, G.pos)); G.mark = null;
      var dl = typeof fmtD === 'function' ? fmtD('ld', d) : d + ' m';
      var t = typeof curTrip === 'function' && curTrip(), rd = t && typeof roundOf === 'function' && roundOf(t, m.roundId);
      var isLd = t && rd && t.id === m.tripId && typeof feat === 'function' && feat(t, 'ld') && compHole(t, rd, 'ld') === m.n - 1;
      if (isLd && m.fromTee && UI.me && typeof saveComp === 'function') {
        saveComp(rd.id, UI.me, 'ld', d);
        toast('🚀 ' + dl + ' saved as your longest drive on the ' + ordinal(m.n) + '. Change it on the scorecard if it\'s not right.');
      } else if (isLd && !m.fromTee) {
        toast('That shot went ' + dl + '. Not saved as your drive, because it wasn\'t hit from the tee.');
      } else {
        toast('That shot went ' + dl);
      }
      schedule();
    },
    gpsSaveGreen: function (el) {
      var n = +el.dataset.v, cid = el.dataset.c, c = cid && S.courses[cid];
      if (!c || !G.pos) return toast('Couldn\'t save that green');
      if (G.saving) return;
      G.saving = { fixes: [], n: n };
      toast('Stand still in the middle of the green for ' + Math.round(G.saveMs / 1000) + ' seconds…');
      schedule();
      setTimeout(function () {
        var fx = (G.saving && G.saving.fixes || []).filter(function (f) { return f.acc <= 30; });
        G.saving = null;
        if (fx.length < 2) { toast('GPS was too rough to save the green. Try again in a moment.'); schedule(); return; }
        var m = weightedMean(fx), cur = S.courses[cid] || c;
        put('courses', cid, Object.assign({}, cur, { greens: Object.assign({}, cur.greens || {}, (function (o) { o[n] = { lat: +m.lat.toFixed(6), lon: +m.lon.toFixed(6), acc: Math.round(m.acc), by: UI.me || null, ts: Date.now() }; return o; })({})) }));
        toast('Saved the ' + ordinal(n) + ' green for everyone (±' + du(m.acc) + ' ' + ul() + ')');
        schedule();
      }, G.saveMs);
    },
  };
})();
