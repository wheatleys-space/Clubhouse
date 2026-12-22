// In-memory stand-in for supabase-js, used only by tests/shim.test.mjs.
(function () {
  const store = new Map(); // "collection\u0000id" -> {collection,id,data}
  const locks = new Map();
  const handlers = [];
  const log = [];
  const k = (c, i) => c + '\u0000' + i;
  function emit(type, row) { handlers.forEach(h => h({ eventType: type, new: type === 'DELETE' ? {} : row, old: type === 'DELETE' ? { collection: row.collection, id: row.id } : {} })); }
  function builder() {
    const st = { filters: [], order: null, range: null, op: 'select', rows: null, single: false };
    const b = {
      select() { return b; },
      eq(f, v) { st.filters.push([f, v]); return b; },
      order(f, o) { st.order = [f, o && o.ascending === false ? -1 : 1]; return b; },
      range(a, z) { st.range = [a, z]; return b; },
      maybeSingle() { st.single = true; return b; },
      upsert(rows) { st.op = 'upsert'; st.rows = Array.isArray(rows) ? rows : [rows]; return b; },
      delete() { st.op = 'delete'; return b; },
      then(res, rej) { return Promise.resolve().then(run).then(res, rej); }
    };
    function match(r) { return st.filters.every(([f, v]) => r[f] === v); }
    function run() {
      log.push(st.op);
      if (st.op === 'upsert' && st.rows.some(r => r.id === 'refused_doc')) return { error: { code: 'P0001', message: 'Clubhouse: You can only post as yourself.' } };
      if (st.op === 'upsert') { st.rows.forEach(r => { const ex = store.has(k(r.collection, r.id)); const row = { collection: r.collection, id: r.id, data: r.data }; store.set(k(r.collection, r.id), row); emit(ex ? 'UPDATE' : 'INSERT', row); }); return { error: null }; }
      if (st.op === 'delete') { [...store.values()].filter(match).forEach(r => { store.delete(k(r.collection, r.id)); emit('DELETE', r); }); return { error: null }; }
      let rows = [...store.values()].filter(match);
      if (st.order) { const [f, d] = st.order; const key = f.startsWith('data->') ? (r => (r.data || {})[f.slice(6)]) : (r => r[f]); rows.sort((a, b) => key(a) > key(b) ? d : key(a) < key(b) ? -d : 0); }
      if (st.range) rows = rows.slice(st.range[0], st.range[1] + 1);
      rows = rows.map(r => ({ id: r.id, data: r.data }));
      if (st.single) return { data: rows[0] || null, error: null };
      return { data: rows, error: null };
    }
    return b;
  }
  // user_prefs: one row per login
  const prefs = new Map();
  function prefsTable() {
    let uidEq = null, row = null, op = 'select';
    const b = { select() { return b; }, eq(f, v) { uidEq = v; return b; }, maybeSingle() { return b; },
      upsert(r) { op = 'upsert'; row = r; return b; },
      then(res, rej) { return Promise.resolve().then(() => { if (op === 'upsert') { prefs.set(row.uid, row.data); window.__prefsSaved = row; return { error: null }; } return { data: prefs.has(uidEq) ? { data: prefs.get(uidEq) } : null, error: null }; }).then(res, rej); } };
    return b;
  }
  const client = {
    auth: {
      getSession: async () => ({ data: { session: window.__nosession ? null : { user: { id: 'uid-mel', email: 'mel@example.com' } } } }),
      signInWithOtp: async (o) => { window.__otpSent = o; return { error: null }; },
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({})
    },
    rpc: async (name, a) => {
      if (name === 'change_log_recent') return { data: [{ id: 9, at: new Date(Date.now() - 7200000).toISOString(), who: 'kev@x.com', name: 'Big Kev', action: 'changed', collection: 'scores', doc_id: 't1_r1_p_kev', data: { pid: 'p_kev' }, fields: ['gross', 'ts'] }, { id: 8, at: new Date().toISOString(), who: 'system', name: null, action: 'added', collection: 'trips', doc_id: 't1', data: { name: 'Canberra Mar 2027' }, fields: [] }], error: null };
      if (name === 'usage_set_alert') { window.__alertStep = a.p_step; return { data: null, error: null }; }
      if (name === 'usage_overview') return { data: { month: '2026-11', cap: window.__cap ?? null, alert_step: window.__alertStep ?? null, spent: 3.42, calls: 17, people: [{ email: 'mel@example.com', name: null, calls: 12, cost: 2.9 }, { email: 'weather-bot', name: null, calls: 5, cost: 0.52 }], months: [{ month: '2026-11', calls: 17, cost: 3.42 }, { month: '2026-10', calls: 3, cost: 0.11 }] }, error: null };
      if (name === 'claude_charge_days') { window.__chargeReq = a; const d = new Date(); const day = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); return { data: window.__chargeRows || [{ day, player: 'pa', cost: 2.0 }, { day, player: 'pb', cost: 1.0 }, { day, player: null, cost: 0.6 }], error: null }; }
      if (name === 'claude_charge') { window.__chargeReq = a; return { data: window.__chargeRows || [{ player: 'pa', cost: 2.0 }, { player: 'pb', cost: 1.0 }, { player: null, cost: 0.6 }], error: null }; }
      if (name === 'usage_set_cap') { window.__cap = a.p_cap; return { data: null, error: null }; }
      if (name === 'access_overview') return { data: { pending: window.__decided ? [] : [{ email: 'mate@example.com', name: 'Big Kev', note: 'August trip', at: '2026-11-28T10:00:00Z' }], approved: [{ email: 'mel@example.com', owner: true, name: null }] }, error: null };
      if (name === 'access_decide') { window.__decided = a; return { data: null, error: null }; }
      if (name === 'clubhouse_me') return { data: { allowed: true, is_owner: true }, error: null };
      if (name === 'acquire_lock') { const l = locks.get(a.p_key); if (l && l.exp > Date.now()) return { data: false, error: null }; locks.set(a.p_key, { h: a.p_holder, exp: Date.now() + a.p_ttl_ms }); return { data: true, error: null }; }
      return { data: null, error: { message: 'no rpc' } };
    },
    from: (t) => t === 'user_prefs' ? prefsTable() : builder(),
    channel: () => { const ch = { on(_e, _f, h) { handlers.push(h); return ch; }, subscribe(cb) { setTimeout(() => cb('SUBSCRIBED'), 0); return ch; } }; return ch; },
    storage: { from: () => ({ upload: async (path) => ({ data: { path }, error: null }) }) },
    functions: { invoke: async (n, o) => {
      if (n === 'push') { (window.__pushCalls = window.__pushCalls || []).push(o.body); return { data: o.body.action === 'key' ? { publicKey: 'BKey' } : { sent: 1 }, error: null }; }
      if (n === 'course' && o.body.name === 'Nowhere') return { data: null, error: { context: new Response(JSON.stringify({ code: 'not_found', message: "Couldn't find a reliable scorecard for Nowhere." }), { status: 404 }) } };
      if (n === 'course' && o.body.name === 'Slowcourse') return { data: null, error: { context: new Response('', { status: 546 }) } };
      if (n === 'course') { window.__courseReq = o.body; return { data: { name: 'Bonville Golf Resort', cached: false, sources: ['https://example.com/scorecard'], tees: [
        { tee: 'Blue', gender: 'men', holes: 18, par: [4,5,3,4,4,4,3,5,4,4,4,3,5,4,4,3,4,5], si: [7,1,17,3,11,9,15,5,13,8,2,18,4,12,10,16,6,14], rating: 73.2, slope: 134 },
        { tee: 'Red', gender: 'women', holes: 18, par: [4,5,3,4,4,4,3,5,4,4,4,3,5,4,4,3,4,5], si: null, rating: null, slope: null }] }, error: null }; }
      if (n === 'signin' && o.body.action === 'welcome') { window.__welcome = o.body; return { data: { sent: true }, error: null }; }
      if (n !== 'signin') return { data: { text: 'Nice drive. Shame about the other 17 holes.' }, error: null };
      if (o.body.email === 'gmail@example.com') { window.__codeReq = o.body; return { data: { allowed: true, sent: o.body.action === 'code' }, error: null }; }
      if (o.body.email !== 'stranger@example.com') return { data: { allowed: true }, error: null };
      if (o.body.action === 'request') { window.__joinReq = o.body; return { data: { allowed: false, request: 'pending' }, error: null }; }
      return { data: { allowed: false, request: null }, error: null };
    } }
  };
  if (window.__seedPrefs) prefs.set('uid-mel', window.__seedPrefs);
  window.__fake = { prefs, store, log, insert(c, id, data) { const row = { collection: c, id, data }; store.set(k(c, id), row); emit('INSERT', row); }, remove(c, id) { const r = store.get(k(c, id)); store.delete(k(c, id)); emit('DELETE', r); } };
  window.supabase = { createClient: () => client };
})();
