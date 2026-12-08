// Service worker: app shell precache (cache-first), catalog responses
// (network-first, cached copy offline) and artwork (cache-first).
// Audio is never intercepted: streams go straight to the network, and
// downloads live in IndexedDB.
//
// VERSION is stamped by build.sh from a hash of the shell files. Deploy only
// after running it, or devices keep the previous build.

const VERSION = '101b602b12';
const SHELL = `verse-shell-${VERSION}`;
const API = 'verse-api';
const IMG = 'verse-img';
const KEEP = [SHELL, API, IMG];

const FILES = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/api.js', 'js/db.js', 'js/i18n.js', 'js/icons.js', 'js/library.js',
  'js/nowplaying.js', 'js/player.js', 'js/ui.js', 'js/views.js', 'js/auth.js', 'js/bili.js', 'js/yt.js', 'js/sync.js', 'js/config.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) if (!KEEP.includes(k)) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('message', (e) => { if (e.data === 'skipWaiting') self.skipWaiting(); });

async function trim(name, max) {
  const c = await caches.open(name);
  const keys = await c.keys();
  for (let i = 0; i < keys.length - max; i++) await c.delete(keys[i]);
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // App shell.
  // (On the relay's origin the API shares the host: only paths inside the
  // app's own scope are shell files.)
  if (url.origin === location.origin && url.pathname.startsWith(new URL(self.registration.scope).pathname)) {
    if (req.mode === 'navigate') {
      e.respondWith(caches.match('index.html', { cacheName: SHELL }).then((r) => r || fetch(req)));
      return;
    }
    // Revalidate on a miss: Pages lets the HTTP cache keep files 10 minutes,
    // which could pair a new shell with an old module.
    e.respondWith(caches.match(req, { ignoreSearch: true, cacheName: SHELL }).then((r) => r || fetch(req, { cache: 'no-cache' })));
    return;
  }

  // Catalog: fresh when online, last copy when not. Streams pass through.
  if (url.hostname === 'api.audius.co') {
    if (url.pathname.endsWith('/stream')) return;
    e.respondWith((async () => {
      try {
        const res = await fetch(req);
        if (res.ok) {
          const copy = res.clone();
          caches.open(API).then((c) => c.put(req, copy)).then(() => trim(API, 300));
        }
        return res;
      } catch (err) {
        const hit = await caches.match(req, { cacheName: API });
        if (hit) return hit;
        throw err;
      }
    })());
    return;
  }

  // The Worker and the relay are authenticated and never cached here.
  if (url.hostname.endsWith('.workers.dev') || url.origin === location.origin) return;

  // Artwork: Audius content nodes, Bilibili covers (hdslb.com), YouTube Music art.
  if (/\/content\/[^/]+\/(150x150|480x480|1000x1000|640x|2000x)\.jpg$/.test(url.pathname) || /(^|\.)(hdslb|googleusercontent|ytimg)\.com$/.test(url.hostname)) {
    e.respondWith((async () => {
      const hit = await caches.match(req, { cacheName: IMG });
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok || res.type === 'opaque') {
        const copy = res.clone();
        caches.open(IMG).then((c) => c.put(req, copy)).then(() => trim(IMG, 600));
      }
      return res;
    })());
  }
});
