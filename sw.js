/* Money Tracker service worker: makes the app open instantly and work fully offline.
   It only caches the app's own files and fonts. Your money data lives in IndexedDB, never here. */
const VERSION = 'mt-v1.11.1';
const APP_FILES = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/util.js',
  'js/db.js',
  'js/store.js',
  'js/smart.js',
  'js/charts.js',
  'js/ui.js',
  'js/views.js',
  'js/sheets.js',
  'js/tidy.js',
  'js/importer.js',
  'js/cloud.js',
  'js/drive.js',
  'js/main.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.addAll(APP_FILES.map((path) => new Request(path, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => /^mt-v\d+\.\d+\.\d+$/.test(k) && k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

// A cached older page does not know about the recovery lock. Check only
// windows inside this app's scope. No URLs or data are returned to the page.
self.addEventListener('message', (event) => {
  if (event.data !== 'tally-check-recovery-windows' || !event.ports[0] || !event.source?.id) return;
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((pages) => {
    const own = pages.filter((page) => page.url.startsWith(self.registration.scope));
    const alone = own.length === 1 && own[0].id === event.source.id;
    event.ports[0].postMessage(alone ? 'only-window' : 'blocked');
  }));
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  /* fonts: cache once, then serve offline */
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com') {
    event.respondWith(
      caches.open('mt-fonts').then((c) =>
        c.match(req).then((hit) => hit || fetch(req).then((res) => { c.put(req, res.clone()); return res; }).catch(() => hit))
      )
    );
    return;
  }
  if (url.origin !== self.location.origin || !url.href.startsWith(self.registration.scope)) return;
  // Keep the installed shell together until another complete release installs.
  event.respondWith(caches.open(VERSION).then(async (cache) => {
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (error) {
      if (req.mode === 'navigate') return cache.match('index.html');
      throw error;
    }
  }));
});
