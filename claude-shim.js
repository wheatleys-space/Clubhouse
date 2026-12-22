/*
  claude-shim.js
  ------------------------------------------------------------------
  Gives The Clubhouse the same window.claude.use(name) API it had as a
  Claude artifact, but backed by Supabase:

    db         -> Postgres table `docs` + Realtime  (plus `locks` for leases)
    user       -> Supabase Auth (email code or magic link)
    assets     -> Supabase Storage, public bucket `clubhouse`
    sample     -> Edge Function `claude` (the API key never reaches the browser)
    downloads  -> a normal browser download

  If config.js has no Supabase URL, this file does nothing and the app
  runs in local mode, exactly as before.
*/
(function () {
  'use strict';
  var cfg = window.CLUBHOUSE_CONFIG || {};
  if (!cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) return;

  var SUPABASE_JS = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js';
  var BUCKET = 'clubhouse';
  var PAGE = 1000; // PostgREST returns at most 1000 rows per request

  // Photos are private (step 29): each one gets a signed link, valid for a week and remembered on
  // this phone. Until it's signed the picture is blank for a moment, then the app redraws.
  var SIGN_TTL = 7 * 86400, BLANK = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
  var SIGNED = {}, signQ = {}, signT = null, BLOB_WHY = {};
  window.CLUBHOUSE_BLOB_WHY = function (id) { return BLOB_WHY[String(id || '')] || ''; };
  try { SIGNED = JSON.parse(localStorage.getItem('ch-signed') || '{}') || {}; } catch (e) { SIGNED = {}; }
  function publicUrl(id) { return cfg.SUPABASE_URL.replace(/\/$/, '') + '/storage/v1/object/public/' + BUCKET + '/' + id; }
  async function signNow() {
    signT = null;
    if (!sb) { signT = setTimeout(signNow, 600); return; }
    var ids = Object.keys(signQ); signQ = {};
    if (!ids.length) return;
    var got = {}, exp = Date.now() + SIGN_TTL * 1000;
    // The photo function signs them (it checks which comps you're in). Storage itself is the backup.
    var why = '';
    try {
      var f = await sb.functions.invoke('photo', { body: { paths: ids } });
      if (f && f.error) {
        why = 'link service ' + (f.error.message || 'error');
        try { var j = await f.error.context.json(); if (j && j.code) why = 'link service: ' + j.code; } catch (x) {}
      }
      var u = (f && f.data && f.data.urls) || {};
      Object.keys(u).forEach(function (k) { if (u[k]) { got[k] = 1; SIGNED[k] = { url: u[k], exp: exp }; } });
      if (f && f.data && !f.error) ids.forEach(function (id) { if (!u[id]) BLOB_WHY[id] = 'not found in the photo store, or not in your comp'; });
    } catch (e) { why = 'link service unreachable'; }
    var rest = ids.filter(function (id) { return !got[id]; });
    if (rest.length) {
      var r = null;
      try { r = await sb.storage.from(BUCKET).createSignedUrls(rest, SIGN_TTL); } catch (e) { r = null; }
      ((r && r.data) || []).forEach(function (x) {
        if (x && x.path && x.signedUrl) { got[x.path] = 1; SIGNED[x.path] = { url: x.signedUrl, exp: exp }; }
        else if (x && x.path && x.error && !BLOB_WHY[x.path]) BLOB_WHY[x.path] = String(x.error);
      });
      if (r && r.error) rest.forEach(function (id) { if (!BLOB_WHY[id]) BLOB_WHY[id] = why || String(r.error.message || r.error); });
    }
    // Not signed (say, before the photos were made private): fall back to the old public link for now.
    ids.forEach(function (id) { if (!got[id]) SIGNED[id] = { url: publicUrl(id), exp: Date.now() + 10 * 60000, tmp: 1 }; });
    var keep = {}, now = Date.now();
    Object.keys(SIGNED).forEach(function (k) { if (SIGNED[k].exp > now && !SIGNED[k].tmp) keep[k] = SIGNED[k]; });
    try { localStorage.setItem('ch-signed', JSON.stringify(keep)); } catch (e) {}
    try { window.dispatchEvent(new Event('clubhouse-blobs')); } catch (e) {}
  }
  window.CLUBHOUSE_BLOB_URL = function (id) {
    id = String(id || '');
    if (/^(https?:|data:)/.test(id)) return id;
    var s = SIGNED[id];
    if (s && s.exp > Date.now() + 3600000) return s.url;
    if (s && s.tmp && s.exp > Date.now()) return s.url;
    signQ[id] = 1;
    if (!signT) signT = setTimeout(signNow, sb ? 30 : 600);
    return BLANK;
  };

  var sb = null; // Supabase client
  var me = null; // { id, email, allowed, is_owner }

  /* ---------------- small helpers ---------------- */
  function loadScript(src) {
    return new Promise(function (res, rej) {
      var s = document.createElement('script');
      s.src = src; s.async = true;
      s.onload = res; s.onerror = function () { rej(new Error('load failed')); };
      document.head.appendChild(s);
    });
  }
  function esc(x) {
    return String(x == null ? '' : x).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function mapErr(error) {
    var code = error && error.code, msg = (error && error.message) || '';
    // A rule in the database said no (see supabase/step13-protect.sql): pass its reason on.
    if (/^Clubhouse: /.test(msg)) return { code: 'forbidden', message: msg.replace(/^Clubhouse: /, '') };
    if (code === '42501' || /row-level security|permission denied/i.test(msg)) return { code: 'invalid_argument', message: msg };
    if (code === '53100' || /quota|exceeded/i.test(msg)) return { code: 'quota_exceeded', message: msg };
    return { code: 'unavailable', message: msg || 'Network problem' };
  }

  /* ---------------- invite links (?join=<comp code>) ---------------- */
  // Kept until the app has added them to the comp, so it survives the sign-in email round trip.
  var JOIN = null, JOIN_NAME = '';
  try {
    var jq = new URLSearchParams(location.search).get('join');
    if (jq && /^[a-z0-9]{1,24}$/i.test(jq)) {
      localStorage.setItem('clubhouse-join', jq.toLowerCase());
      var u = new URL(location.href); u.searchParams.delete('join'); history.replaceState(null, '', u.pathname + u.search + u.hash);
    }
    JOIN = localStorage.getItem('clubhouse-join');
  } catch (e) {}
  async function inviteName() {
    if (!JOIN || JOIN_NAME) return JOIN_NAME;
    try { var r = await sb.functions.invoke('signin', { body: { action: 'invite', comp: JOIN } }); JOIN_NAME = (r.data && r.data.name) || ''; } catch (e) {}
    if (!JOIN_NAME) { try { localStorage.removeItem('clubhouse-join'); } catch (e) {} JOIN = null; }
    return JOIN_NAME;
  }
  function inviteLine() { return JOIN_NAME ? '<p style="margin:0 0 12px;text-align:center;background:#e8f3ec;border-radius:10px;padding:10px">🎉 You\'ve been invited to <b>' + esc(JOIN_NAME) + '</b>.</p>' : ''; }

  /* ---------------- sign-in screen ---------------- */
  var overlay = null;
  function showOverlay(html) {
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = 'ch-auth';
      overlay.setAttribute('style', [
        'position:fixed', 'inset:0', 'z-index:99999', 'background:#f5f1e6', 'color:#1d2420',
        'display:flex', 'align-items:center', 'justify-content:center', 'padding:16px',
        'font:15px/1.45 Inter,system-ui,sans-serif', 'overflow:auto'
      ].join(';'));
      var mount = function () { document.body.appendChild(overlay); };
      if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
    }
    overlay.innerHTML = '<div style="width:100%;max-width:380px;background:#fffdf7;border:1px solid #e3ddcd;border-radius:14px;padding:22px 18px;box-shadow:0 6px 24px rgba(0,0,0,.06)">' +
      '<div style="text-align:center"><img src="' + (window.OWNER_APP ? 'owner/logo.png' : window.PERSONAL_APP ? 'personal/logo.png' : 'logo.png') + '" alt="" width="96" height="96" style="width:96px;height:96px;border-radius:14px;filter:drop-shadow(0 2px 4px rgba(0,0,0,.25))"></div>' +
      '<h2 style="font-family:Fraunces,Georgia,serif;text-align:center;margin:6px 0 14px;font-size:24px">The Clubhouse</h2>' +
      html + '</div>';
    return overlay;
  }
  function hideOverlay() { if (overlay) { overlay.remove(); overlay = null; } }
  var BTN = 'display:block;width:100%;margin-top:10px;padding:12px;border-radius:10px;border:0;background:' + (window.OWNER_APP ? '#1f4e8c' : window.PERSONAL_APP ? '#a87a00' : '#0f6b40') + ';color:#fff;font-weight:600;font-size:16px';
  var BTN2 = 'display:block;width:100%;margin-top:8px;padding:10px;border-radius:10px;border:1px solid #e3ddcd;background:#fff;color:#1d2420;font-size:15px';
  var INPUT = 'display:block;width:100%;box-sizing:border-box;padding:12px;border-radius:10px;border:1px solid #e3ddcd;font-size:16px;background:#fff';

  function showError(msg) {
    showOverlay('<p style="text-align:center">' + esc(msg) + '</p><button style="' + BTN + '" onclick="location.reload()">Try again</button>');
  }

  function askEmail(prefill, note) {
    return new Promise(function (resolve) {
      var o = showOverlay(inviteLine() +
        '<p style="margin:0 0 12px;text-align:center">Pop in your email and we\'ll send you a sign-in code. New here? Same thing: we\'ll check if you\'re on the list, and if not you can ask to join.</p>' +
        (note ? '<p style="margin:0 0 12px;color:#b4432f;text-align:center">' + esc(note) + '</p>' : '') +
        '<form id="ch-email"><input style="' + INPUT + '" type="email" name="email" autocomplete="email" inputmode="email" required placeholder="you@example.com" value="' + esc(prefill || '') + '">' +
        '<button style="' + BTN + '" type="submit">Send my code</button></form>' +
        '<p style="margin:14px 0 0;text-align:center;font-size:15px"><a href="' + ((window.PERSONAL_APP || window.OWNER_APP) ? '../' : '') + 'videos/01-sign-in.mp4" target="_blank" rel="noopener" style="color:inherit;font-weight:600">🎬 Watch how to sign in (1:23)</a></p>');
      o.querySelector('form').onsubmit = function (e) {
        e.preventDefault();
        var email = String(new FormData(e.target).get('email') || '').trim().toLowerCase();
        if (email) resolve(email);
      };
    });
  }

  // Not on the approved list: offer "Ask to join", then wait for the owner.
  // Resolves with the email to try next (the same one once approved).
  function notOnList(email, status) {
    return new Promise(function (resolve) {
      var poll = null;
      function done(next) { clearInterval(poll); resolve(next); }
      function otherBtn(o) { o.querySelector('#ch-other').onclick = async function () { clearInterval(poll); resolve(await askEmail(email)); }; }
      var OTHER = '<button style="' + BTN2 + '" id="ch-other">Use a different email</button>';

      function waiting(name) {
        var o = showOverlay('<p style="text-align:center">' + (name ? 'Thanks, <b>' + esc(name) + '</b>. ' : '') +
          'Your request to join is with ' + (JOIN_NAME ? esc(JOIN_NAME) + '\'s admin' : 'the app owner') + '.</p>' +
          '<p style="text-align:center;color:#6b726c">Keep this screen open and it will let you in as soon as you\'re approved. Or close it and come back later.</p>' + OTHER);
        otherBtn(o);
        poll = setInterval(async function () {
          if (document.hidden) return;
          var r = await sb.functions.invoke('signin', { body: { email: email } });
          if (r.error || !r.data) return;
          if (r.data.allowed) done(email);
          else if (r.data.request === 'declined') { clearInterval(poll); declined(); }
        }, 15000);
      }
      function declined() {
        var o = showOverlay('<p style="text-align:center"><b>' + esc(email) + '</b> isn\'t on the list.</p>' +
          '<p style="text-align:center;color:#6b726c">If you think that\'s a mistake, have a word with ' + (JOIN_NAME ? 'whoever sent your invite' : 'the app owner') + '.</p>' + OTHER);
        otherBtn(o);
      }
      function ask(msg) {
        var RAD = 'display:flex;gap:10px;align-items:flex-start;padding:10px;border:1px solid #e3ddcd;border-radius:10px;margin-top:8px;background:#fff';
        var o = showOverlay(inviteLine() + '<p style="margin:0 0 12px;text-align:center"><b>' + esc(email) + '</b> isn\'t on the list yet. ' +
          (JOIN_NAME ? 'Ask to join and ' + esc(JOIN_NAME) + '\'s admin can let you in.' : 'Ask to join and you\'ll be let in.') + '</p>' +
          (msg ? '<p style="margin:0 0 12px;color:#b4432f;text-align:center">' + esc(msg) + '</p>' : '') +
          '<form id="ch-join"><input style="' + INPUT + '" name="name" maxlength="60" required autocomplete="name" placeholder="Your name">' +
          (JOIN_NAME ? '' : '<div style="margin-top:10px;font-weight:600">What are you after?</div>' +
            '<label style="' + RAD + '"><input type="radio" name="intent" value="join" checked style="margin-top:3px"><span><b>Join a group</b><br><span style="color:#6b726c;font-size:14px">My mates already use the Clubhouse. Tip: ask them for their invite link, it gets you in faster.</span></span></label>' +
            '<label style="' + RAD + '"><input type="radio" name="intent" value="new" style="margin-top:3px"><span><b>Start a new group</b><br><span style="color:#6b726c;font-size:14px">I want to run our own comp and golf weekends.</span></span></label>') +
          '<input style="' + INPUT + ';margin-top:8px" name="note" maxlength="200" placeholder="' + (JOIN_NAME ? 'Anything the admin should know (optional)' : 'Your group, or who you know (optional)') + '">' +
          '<button style="' + BTN + '" type="submit">Ask to join</button></form>' + OTHER);
        otherBtn(o);
        o.querySelector('form').onsubmit = async function (e) {
          e.preventDefault();
          var fd = new FormData(e.target), name = String(fd.get('name') || '').trim();
          if (!name) return;
          showOverlay('<p style="text-align:center">Sending your request…</p>');
          var intent = JOIN_NAME ? 'join' : String(fd.get('intent') || 'join');
          try { if (intent === 'new') localStorage.setItem('clubhouse-newgroup', '1'); } catch (x) {}
          var r = await sb.functions.invoke('signin', { body: { email: email, action: 'request', name: name, note: String(fd.get('note') || ''), comp: JOIN_NAME ? JOIN : '', intent: intent } });
          var d = r.data || {};
          if (d.allowed) return done(email);
          if (d.request === 'pending') return waiting(name);
          if (d.request === 'declined') return declined();
          ask('That didn\'t send. Please try again in a minute.');
        };
      }

      if (status === 'pending') waiting('');
      else if (status === 'declined') declined();
      else ask('');
    });
  }

  async function signIn() {
    if (JOIN) { showOverlay('<p style="text-align:center">Opening your invite…</p>'); await inviteName(); }
    var email = await askEmail(localStorage.getItem('ch-last-email') || '');
    for (;;) {
      showOverlay('<p style="text-align:center">Sending…</p>');
      // Ask the server whether this email is on the approved list (and make
      // their account if so). Public sign-ups are off, so this is the only way in.
      // The server emails the code itself (from the Clubhouse Gmail). Only if it can't does Supabase send it.
      var chk = await sb.functions.invoke('signin', { body: { email: email, action: 'code' } });
      if (!chk.error && chk.data && chk.data.allowed === false) {
        email = await notOnList(email, chk.data.request);
        continue;
      }
      var sentByUs = !chk.error && chk.data && (chk.data.sent || chk.data.wait);
      var otpOpts = { email: email, options: { emailRedirectTo: location.origin + location.pathname, shouldCreateUser: false } };
      var r = sentByUs ? { error: null } : await sb.auth.signInWithOtp(otpOpts);
      // The server's own try already used this email's one-a-minute allowance, so wait it out once and try again.
      var wm = r.error && /after (\d+) seconds?/i.exec(r.error.message || '');
      if (wm && +wm[1] <= 65) {
        showOverlay('<p style="text-align:center">Sending your code to <b>' + esc(email) + '</b>…<br>This can take up to a minute. Please keep this screen open.</p>');
        await new Promise(function (res) { setTimeout(res, (+wm[1] + 2) * 1000); });
        r = await sb.auth.signInWithOtp(otpOpts);
      }
      if (r.error) {
        // Tell the owner privately what went wrong (shows in Owner › People › Sign-in problems), so nobody has to chase it.
        try { sb.functions.invoke('signin', { body: { email: email, action: 'problem', note: chk.error ? 'sign-in check failed, then backup sender' : 'backup sender', name: String(r.error.message || r.error).slice(0, 300) } }).catch(function () {}); } catch (e) {}
        email = await askEmail(email, /rate|seconds/i.test(r.error.message) ? 'We couldn\'t send your code just now. We\'ve let the organiser know. Wait a few minutes, then try again.' : (chk.error ? 'We couldn\'t check your email just now. Please try again in a minute.' : /signups? not allowed|user not found/i.test(r.error.message) ? 'That email isn\'t set up yet. Ask your admin to check it\'s approved exactly as typed.' : 'The sign-in email couldn\'t be sent. Please try again in a few minutes.') + ' (' + String(r.error.message || r.error.code || 'error').slice(0, 80) + ')');
        continue;
      }
      localStorage.setItem('ch-last-email', email);
      var res = await new Promise(function (resolve) {
        var o = showOverlay(
          '<p style="margin:0 0 12px;text-align:center">We\'ve emailed <b>' + esc(email) + '</b>.<br>Type the code from the email' + (sentByUs ? '' : ', or tap the link in it') + '.</p>' +
          '<p style="margin:0 0 12px;text-align:center;font-size:13px;color:#7a7465">Not there after a minute? Check your junk or spam folder. If you have more than one, use the newest email.</p>' +
          '<form id="ch-code"><input style="' + INPUT + ';text-align:center;letter-spacing:.3em;font-size:22px" name="code" inputmode="numeric" autocomplete="one-time-code" maxlength="10" required placeholder="123456">' +
          '<button style="' + BTN + '" type="submit">Sign in</button></form>' +
          '<p id="ch-msg" style="color:#b4432f;text-align:center;min-height:1em;margin:8px 0 0"></p>' +
          '<button style="' + BTN2 + '" id="ch-again">Send me a new code</button>' +
          '<button style="' + BTN2 + '" id="ch-back">Use a different email</button>');
        o.querySelector('#ch-back').onclick = function () { resolve({ back: true }); };
        o.querySelector('#ch-again').onclick = function () { resolve({ again: true }); };
        o.querySelector('form').onsubmit = async function (e) {
          e.preventDefault();
          var token = String(new FormData(e.target).get('code') || '').replace(/\s/g, '');
          var v = await sb.auth.verifyOtp({ email: email, token: token, type: 'email' });
          if (v.error && !/rate|seconds/i.test(v.error.message || '')) { var v2 = await sb.auth.verifyOtp({ email: email, token: token, type: 'magiclink' }); if (!v2.error) v = v2; }
          if (v.error) { o.querySelector('#ch-msg').textContent = /expired/i.test(v.error.message || '') ? 'That code has expired. Tap Send me a new code.' : /rate|seconds/i.test(v.error.message || '') ? 'Too many tries. Wait a minute, then try again.' : 'That code didn\'t work. Check it matches the newest email, or tap Send me a new code.'; return; }
          resolve({ session: v.data.session });
        };
        // Signed in by tapping the link in another tab
        sb.auth.onAuthStateChange(function (ev, session) { if (ev === 'SIGNED_IN' && session) resolve({ session: session }); });
      });
      if (res.back) { email = await askEmail(email); continue; }
      if (res.again) continue;
      return res.session;
    }
  }

  async function boot() {
    try { await loadScript(SUPABASE_JS); }
    catch (e) { showError('We can\'t reach the Clubhouse right now. Check your connection.'); return new Promise(function () {}); }
    sb = window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY, {
      // The Owner app (/owner) keeps its own sign-in, so it can use the owner account while the main app uses a golfer's
      auth: Object.assign({ persistSession: true, autoRefreshToken: true, detectSessionInUrl: true }, window.OWNER_APP ? { storageKey: 'clubhouse-owner-auth' } : {})
    });
    window.ClubhouseSupabase = sb;
    var s = await sb.auth.getSession();
    var session = s.data && s.data.session;
    if (!session) session = await signIn();
    showOverlay('<p style="text-align:center">Opening the Clubhouse…</p>');
    var r = await sb.rpc('clubhouse_me');
    if (r.error) { showError('Something went wrong signing you in. Please try again.'); return new Promise(function () {}); }
    var info = r.data || {};
    if (!info.allowed) {
      var o = showOverlay('<p style="text-align:center">You\'re signed in as <b>' + esc(session.user.email) + '</b>, but you\'re not on the list yet.</p>' +
        '<p style="text-align:center">Ask the app owner to add this email, then tap Try again.</p>' +
        '<button style="' + BTN + '" onclick="location.reload()">Try again</button>' +
        '<button style="' + BTN2 + '" id="ch-out">Use a different email</button>');
      o.querySelector('#ch-out').onclick = function () { sb.auth.signOut().then(function () { try { if (window.dcClear) window.dcClear(); } catch (e) {} location.reload(); }); };
      return new Promise(function () {});
    }
    me = { id: session.user.id, email: session.user.email, allowed: true, is_owner: !!info.is_owner, player_id: info.player_id || null };
    // The player the owner linked this person to when approving them (the app links it on first sign-in).
    window.CLUBHOUSE_ME = { email: me.email, is_owner: me.is_owner, player_id: me.player_id, main: info.main !== false, invited: info.invited || null };
    sb.auth.onAuthStateChange(function (ev) { if (ev === 'SIGNED_OUT') location.reload(); });
    window.clubhouseSignOut = function () { try { if (window.dcClear) window.dcClear(); } catch (e) {} return sb.auth.signOut(); };
    hideOverlay();
    return me;
  }

  var ready = null;
  function whenReady() { if (!ready) ready = boot(); return ready; }

  /* ---------------- db ---------------- */
  async function fetchRows(col, order, limit) {
    var out = [], from = 0;
    for (;;) {
      var want = limit ? Math.min(PAGE, limit - out.length) : PAGE;
      if (want <= 0) break;
      var q = sb.from('docs').select('id,data').eq('collection', col);
      q = order ? q.order('data->' + order.field, { ascending: order.dir !== 'desc' }) : q.order('id');
      var r = await q.range(from, from + want - 1);
      if (r.error) throw mapErr(r.error);
      out = out.concat(r.data || []);
      if (!r.data || r.data.length < want) break;
      from += want;
    }
    return out;
  }
  function makeSnap(rows) {
    var docs = rows.map(function (r) { return { id: r.id, exists: true, data: function () { return r.data; } }; });
    return { docs: docs, size: docs.length, empty: !docs.length, metadata: { fromCache: false, hasPendingWrites: false },
      forEach: function (fn) { docs.forEach(fn); } };
  }

  // One Realtime channel for the whole table; changes are routed by collection.
  var listeners = new Set();
  var channel = null, hiddenAt = 0, wasDown = false;
  function ensureChannel() {
    if (channel) return;
    channel = sb.channel('clubhouse-docs')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, function (p) {
        var row = p.eventType === 'DELETE' ? p.old : p.new;
        if (!row || !row.collection) return;
        listeners.forEach(function (l) { if (l.col === row.collection) l.apply(p.eventType, row); });
      })
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED') { if (wasDown) refetchAll(); wasDown = false; }
        else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') wasDown = true;
      });
    // Phones pause background tabs; catch up on anything missed when the app comes back.
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) hiddenAt = Date.now();
      else if (hiddenAt && Date.now() - hiddenAt > 20000) refetchAll();
    });
  }
  function refetchAll() { listeners.forEach(function (l) { l.load(); }); }
  // After a refused save, reload that collection so the screen shows what's really saved.
  window.CLUBHOUSE_REFETCH = function (col) { listeners.forEach(function (l) { if (l.col === col) l.load(); }); };

  function Listener(col, order, limit, cb, onErr) {
    var self = this, map = new Map(), loading = false, pending = [], timer = null;
    this.col = col;
    function emit() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        var rows = Array.from(map.values());
        if (order) {
          var f = order.field, d = order.dir === 'desc' ? -1 : 1;
          rows.sort(function (a, b) { var x = (a.data || {})[f], y = (b.data || {})[f]; return x === y ? 0 : (x > y ? d : -d); });
        }
        if (limit) rows = rows.slice(0, limit);
        try { cb(makeSnap(rows)); } catch (e) { console.error(e); }
      }, 30);
    }
    this.apply = function (type, row) {
      if (loading) { pending.push([type, row]); return; }
      if (type === 'DELETE') map.delete(row.id); else map.set(row.id, { id: row.id, data: row.data });
      emit();
    };
    this.load = async function () {
      loading = true; pending = [];
      try {
        var rows = await fetchRows(col, order, limit);
        map = new Map(rows.map(function (r) { return [r.id, r]; }));
        loading = false;
        pending.forEach(function (p) { self.apply(p[0], p[1]); });
        pending = [];
        emit();
      } catch (e) { loading = false; if (onErr) onErr(e); }
    };
  }

  function Query(col, order, limit) {
    this.col = col; this._order = order || null; this._limit = limit || null;
  }
  Query.prototype.orderBy = function (field, dir) { return new Query(this.col, { field: field, dir: dir || 'asc' }, this._limit); };
  Query.prototype.limit = function (n) { return new Query(this.col, this._order, n); };
  Query.prototype.doc = function (id) { return new DocRef(this.col, String(id)); };
  Query.prototype.get = async function () { return makeSnap(await fetchRows(this.col, this._order, this._limit)); };
  Query.prototype.onSnapshot = function (cb, onErr) {
    ensureChannel();
    var l = new Listener(this.col, this._order, this._limit, cb, onErr);
    listeners.add(l); l.load();
    return function () { listeners.delete(l); };
  };

  function DocRef(col, id) { this.col = col; this.id = id; }
  DocRef.prototype.set = async function (data) {
    var r = await sb.from('docs').upsert({ collection: this.col, id: this.id, data: data, updated_at: new Date().toISOString() });
    if (r.error) throw mapErr(r.error);
  };
  DocRef.prototype.get = async function () {
    var r = await sb.from('docs').select('data').eq('collection', this.col).eq('id', this.id).maybeSingle();
    if (r.error) throw mapErr(r.error);
    var d = r.data ? r.data.data : undefined;
    return { id: this.id, exists: !!r.data, data: function () { return d; } };
  };
  DocRef.prototype.delete = async function () {
    var r = await sb.from('docs').delete().eq('collection', this.col).eq('id', this.id);
    if (r.error) throw mapErr(r.error);
  };
  // Lease: only one device runs a given Claude job at a time.
  DocRef.prototype.acquire = async function (o) {
    o = o || {};
    var r = await sb.rpc('acquire_lock', { p_key: this.col + '/' + this.id, p_holder: String(o.holder || 'anon'), p_ttl_ms: Math.round(o.ttlMs || 60000) });
    return { acquired: !r.error && r.data === true };
  };

  var db = {
    collection: function (name) { return new Query(String(name)); },
    doc: function (path) {
      var i = String(path).indexOf('/');
      return new DocRef(path.slice(0, i), path.slice(i + 1));
    }
  };

  /* ---------------- user ---------------- */
  var user = {
    id: async function () { return me.id; },
    email: async function () { return me.email; },
    isOwner: async function () { return me.is_owner; },
    can: async function (perm) { return perm === 'data.write' ? me.allowed : null; }
  };

  /* ---------------- assets ---------------- */
  var assets = {
    upload: async function (blob, opts) {
      var type = (opts && opts.type) || blob.type || 'image/jpeg';
      var ext = (type.split('/')[1] || 'jpg').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
      var uuid = (crypto.randomUUID ? crypto.randomUUID() : Date.now() + '-' + Math.random().toString(36).slice(2));
      // Filed under the comp it belongs to, so only that comp can see it (step 29).
      var comp = String(window.CLUBHOUSE_COMP || 'main').replace(/[^a-z0-9]/g, '') || 'main';
      var FNWHY = '';
      // Through the photo function first (it checks you're in the comp, then saves it with the server key).
      try {
        var b64 = await new Promise(function (res, rej) { var fr = new FileReader(); fr.onload = function () { res(String(fr.result).split(',')[1] || ''); }; fr.onerror = rej; fr.readAsDataURL(blob); });
        var f = await sb.functions.invoke('photo', { body: { action: 'upload', comp: comp, type: type, data: b64 } });
        if (f && f.data && f.data.id) return { id: f.data.id, url: window.CLUBHOUSE_BLOB_URL(f.data.id) };
        if (f && f.error) { var why = ''; try { var j = await f.error.context.json(); why = (j && (j.detail || j.code)) || ''; } catch (x) {} if (/too_large/.test(why)) { var e1 = new Error('That photo is too big'); e1.code = 'too_large'; throw e1; } console.warn('photo upload via function failed', why); FNWHY = why || 'error'; }
      } catch (e) { if (e && e.code === 'too_large') throw e; }
      var path = 'c/' + comp + '/' + new Date().toISOString().slice(0, 7) + '/' + uuid + '.' + ext;
      var r = await sb.storage.from(BUCKET).upload(path, blob, { contentType: type, cacheControl: '31536000', upsert: false });
      if (r.error) { var me2 = mapErr(r.error); if (FNWHY) { try { me2.message = 'Photo didn\'t save (' + FNWHY + ')'; } catch (x) {} } throw me2; }
      return { id: path, url: window.CLUBHOUSE_BLOB_URL(path) };
    }
  };

  /* ---------------- sample (Claude) ---------------- */
  async function callClaude(body) {
    if (typeof window.CLUBHOUSE_COMP_BASE === 'string') body.comp = window.CLUBHOUSE_COMP_BASE;
    if (window.CLUBHOUSE_TRIP_ID) body.trip = String(window.CLUBHOUSE_TRIP_ID);
    // The Personal app's calls are tagged by feature, so golfers (and the Owner app) can see them separately
    if (window.PERSONAL_APP) body.trip = 'personal-' + String(window.PERS_TAG || 'other').replace(/[^a-z]/g, '').slice(0, 20);
    var r = await sb.functions.invoke('claude', { body: body });
    if (r.error) {
      var detail = null;
      try { detail = await r.error.context.json(); } catch (e) {}
      throw { code: (detail && detail.code) || 'unavailable', message: (detail && detail.message) || 'Claude is not available right now' };
    }
    return r.data || {};
  }
  function toBase64(blob) {
    return new Promise(function (res, rej) {
      var fr = new FileReader();
      fr.onload = function () { res(String(fr.result).split(',')[1]); };
      fr.onerror = rej;
      fr.readAsDataURL(blob);
    });
  }
  async function prepImages(list) {
    var out = [];
    for (var i = 0; i < (list || []).length; i++) {
      var f = list[i];
      try { if (typeof window.shrinkImage === 'function') f = await window.shrinkImage(f); } catch (e) {}
      var t = f.type && /^image\/(jpeg|png|gif|webp)$/.test(f.type) ? f.type : 'image/jpeg';
      out.push({ media_type: t, data: await toBase64(f) });
    }
    return out;
  }
  function parseJson(text) {
    text = String(text || '');
    try { return JSON.parse(text); } catch (e) {}
    var m = text.match(/[\[{][\s\S]*[\]}]/);
    if (m) { try { return JSON.parse(m[0]); } catch (e) {} }
    throw { code: 'bad_json', message: 'Claude did not return JSON' };
  }
  var sample = async function (prompt, opts) {
    var d = await callClaude({ prompt: String(prompt), images: await prepImages(opts && opts.images) });
    return { text: d.text || '' };
  };
  sample.json = async function (prompt, opts) {
    var d = await callClaude({ prompt: String(prompt), images: await prepImages(opts && opts.images), json: true });
    return parseJson(d.text);
  };
  sample.limits = async function () { return { images: { max: 4 } }; };

  /* ---------------- downloads ---------------- */
  var downloads = {
    save: async function (o) {
      var blob = o.data instanceof Blob ? o.data : new Blob([o.data], { type: 'application/json' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob); a.download = o.filename || 'download';
      document.body.appendChild(a); a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
    }
  };

  var caps = { db: db, user: user, assets: assets, sample: sample, downloads: downloads };
  window.claude = {
    use: async function (name) {
      await whenReady();
      if (!caps[name]) throw new Error('Unknown capability: ' + name);
      return caps[name];
    }
  };
})();
