/* The Clubhouse service worker: shows push notifications, opens the app when one is tapped,
   and keeps a copy of the app's own files so it opens quickly on a weak signal (or none).
   The app's files always come from the network first, so you get the latest version whenever
   there's a decent signal; the saved copy is only used if the network is slow or down.
   Data (scores, chat) and sign-in never go through this cache. */
const CACHE = 'clubhouse-app-v3';
const SLOW_MS = 4000; // after this long, use the saved copy and keep fetching in the background
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil((async () => {
  for (const k of await caches.keys()) if (k !== CACHE && k.startsWith('clubhouse-app-')) await caches.delete(k);
  await self.clients.claim();
})()));

function cacheable(req) {
  if (req.method !== 'GET') return false;
  if (self.location.hostname === 'localhost') return false; // not when testing on this computer
  const u = new URL(req.url);
  if (u.searchParams.has('fresh')) return false; // the app's own update check
  if (/\/videos\//.test(u.pathname)) return false; // how-to videos stream straight from the site (too big to keep)
  if (u.origin === self.location.origin) return !/\/(sw|config)\.js$/.test(u.pathname); // settings always come fresh
  // The pinned Supabase library from the CDN (it never changes at a given version)
  return u.hostname === 'cdn.jsdelivr.net' && /@supabase\/supabase-js@[0-9.]+/.test(u.pathname);
}

async function fromNetwork(req) {
  const res = await fetch(req);
  if (res && res.ok) {
    const c = await caches.open(CACHE), u = new URL(req.url);
    // Drop older versions of the same file (each update gives the scripts a new ?v=)
    if (u.search) for (const k of await c.keys()) { const ku = new URL(k.url); if (ku.pathname === u.pathname && ku.search !== u.search) c.delete(k); }
    c.put(req, res.clone()).catch(() => {});
  }
  return res;
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (!cacheable(req)) return;
  const pinned = new URL(req.url).hostname === 'cdn.jsdelivr.net';
  e.respondWith((async () => {
    const saved = await caches.match(req, { ignoreSearch: req.mode === 'navigate' });
    if (pinned && saved) return saved;
    const net = fromNetwork(req);
    if (!saved) return net;
    // Network first, but don't wait forever on a weak signal
    const slow = new Promise((r) => setTimeout(() => r(null), SLOW_MS));
    try { const r = await Promise.race([net, slow]); if (r && r.ok) return r; } catch (x) { /* offline */ }
    e.waitUntil(net.catch(() => {}));
    return saved;
  })());
});

self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (x) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'The Clubhouse', {
    body: d.body || '',
    icon: 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.tag || undefined,
    data: { url: d.url || './' },
  }));
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || './';
  const target = new URL(url, self.registration.scope);
  const app = (u) => /\/personal\//.test(u) ? 'personal' : /\/owner\//.test(u) ? 'owner' : 'main';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    // The open window of the same app (green, yellow or owner) gets focus and the link, e.g. ?go=access
    for (const c of list) if ('focus' in c && app(new URL(c.url).pathname) === app(target.pathname)) {
      try { c.postMessage({ type: 'go', url: target.href }); } catch (err) {}
      return c.focus();
    }
    return self.clients.openWindow(target.href);
  }));
});
