// Grand Ledger service worker — keeps the app opening (and never crashing) when offline.
// Live data (prices, wiki, hiscores, /api/*) always goes straight to the network.
const CACHE = 'gl-shell-v11';
const SHELL = ['/', '/manifest.json', '/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png', '/privacy'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys()
    .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
    .then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    // Network first, so updates show up right away; fall back to the saved copy offline.
    e.respondWith(
      fetch(req).then(res => {
        if (res.ok && !res.redirected) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); return res; }
        if (res.ok) return res;
        return caches.match('/').then(c => c || res);
      }).catch(() => caches.match(req).then(c => c || caches.match('/')))
    );
    return;
  }
  e.respondWith(
    caches.match(req).then(hit => hit || fetch(req).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then(c => c.put(req, copy)); }
      return res;
    }))
  );
});

// Push: the push itself is empty; ask the server what to show.
self.addEventListener('push', e => e.waitUntil(onPush()));
async function onPush() {
  const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  let msgs = [];
  try {
    const sub = await self.registration.pushManager.getSubscription();
    if (sub) {
      const r = await fetch('/api/push/inbox', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint }) });
      msgs = (await r.json()).messages || [];
    }
  } catch (e) {}
  // App open on screen: it already shows its own alerts and timers, so just pass the messages along.
  if (wins.some(w => w.visibilityState === 'visible')) { wins.forEach(w => w.postMessage({ push: msgs })); return; }
  if (!msgs.length) msgs = [{ title: 'Grand Ledger', body: 'Something new for you. Tap to open.', url: '/' }];
  for (const m of msgs.slice(0, 4)) {
    await self.registration.showNotification(m.title || 'Grand Ledger', { body: m.body || '', icon: '/icon-192.png', tag: 'gl-' + (m.id || Date.now()), data: { url: m.url || '/' } });
  }
}
self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (new URL(w.url).origin === self.location.origin && 'focus' in w) { await w.focus(); w.postMessage({ open: url }); return; }
    }
    await self.clients.openWindow(url);
  })());
});
