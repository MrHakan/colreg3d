/* Versioned, immutable offline snapshots. An update activates only after Reload. */
const APP_VERSION = '1.12.1';
const THREE_VERSION = '0.185.1';
// Caches are origin-wide; isolate each project path before deleting old versions.
const CACHE_PREFIX = `colreg3d-${encodeURIComponent(new URL(self.registration.scope).pathname)}-`;
const SHELL_CACHE = `${CACHE_PREFIX}shell-v${APP_VERSION}`;
const VENDOR_CACHE = `${CACHE_PREFIX}vendor-three-${THREE_VERSION}`;

const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './manifest.json',
  './js/main.js',
  './js/navigation.js',
  './js/encounter.js',
  './js/encounter-view.js',
  './js/storage.js',
  './js/catalogue.js',
  './js/quiz-core.js',
  './js/scene.js',
  './js/lights.js',
  './js/colreg-data.js',
  './js/quiz.js',
  './js/simulator.js',
  './js/ship-models.js',
  './js/sim-core.js',
  './js/debrief.js',
  './js/domain.js',
  './js/imazu.js',
  './js/sim-world.js',
  './js/voyage.js',
  './data/colreg-rules.json',
  './assets/icons/icon.svg',
  './assets/icons/icon-192.png',
  './assets/icons/icon-512.png',
  './assets/icons/icon-maskable-512.png'
];


const VENDOR_ASSETS = [
  './vendor/three/three.module.min.js',
  './vendor/three/three.core.min.js',
  './vendor/three/addons/controls/OrbitControls.js'
];
const absolute = (path) => new URL(path, self.registration.scope).href;
const shellURLs = new Set(APP_SHELL.map(absolute));
const vendorURLs = new Set(VENDOR_ASSETS.map(absolute));
const NAV_TIMEOUT_MS = 3500;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const shell = await caches.open(SHELL_CACHE);
    await shell.addAll(APP_SHELL);
    const vendor = await caches.open(VENDOR_CACHE);
    const missing = [];
    for (const path of VENDOR_ASSETS) if (!await vendor.match(absolute(path))) missing.push(path);
    if (missing.length) await vendor.addAll(missing);
  })());
  // No skipWaiting here: an active page keeps its own matching module snapshot.
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([SHELL_CACHE, VENDOR_CACHE]);
    await Promise.all((await caches.keys()).filter((name) =>
      name.startsWith(CACHE_PREFIX) && !keep.has(name)).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === 'navigate') {
    event.respondWith(navigation(request));
  } else if (vendorURLs.has(url.href)) {
    event.respondWith(cacheFirst(request, VENDOR_CACHE));
  } else if (shellURLs.has(url.href)) {
    event.respondWith(cacheFirst(request, SHELL_CACHE));
  }
  // Unknown files are neither intercepted nor accumulated in the shell cache.
});

async function cacheFirst(request, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(request);
  if (hit) return hit;
  try {
    const response = await fetch(request);
    if (response.ok && response.status === 200 && response.type === 'basic')
      await cache.put(request, response.clone());
    return response;
  } catch {
    return new Response('Offline asset unavailable', { status: 504 });
  }
}

async function navigation(request) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(absolute('./index.html'));
  if (hit) return hit;
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), NAV_TIMEOUT_MS);
  try {
    const response = await fetch(request, { signal: abort.signal });
    if (response.ok && response.headers.get('content-type')?.includes('text/html')) return response;
  } catch { /* Serve a useful error if storage was cleared while offline. */ }
  finally { clearTimeout(timer); }
  return new Response('<!doctype html><meta charset="utf-8"><title>Offline</title>' +
    '<h1>COLREG 3D is offline</h1><p>Reconnect once to complete installation.</p>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

self.addEventListener('message', (event) => {
  if (event.data?.type === 'SKIP_WAITING') {
    event.waitUntil(self.skipWaiting());
  } else if (event.data?.type === 'GET_STATUS' && event.ports?.[0]) {
    event.waitUntil((async () => {
      const [shell, vendor] = await Promise.all([caches.open(SHELL_CACHE), caches.open(VENDOR_CACHE)]);
      const count = async (cache, paths) => (await Promise.all(paths.map((path) => cache.match(absolute(path)))))
        .filter(Boolean).length;
      const [shellCached, vendorCached] = await Promise.all([
        count(shell, APP_SHELL), count(vendor, VENDOR_ASSETS)
      ]);
      event.ports[0].postMessage({ appVersion: APP_VERSION, threeVersion: THREE_VERSION,
        shellCached, shellExpected: APP_SHELL.length, vendorCached, vendorExpected: VENDOR_ASSETS.length,
        complete: shellCached === APP_SHELL.length && vendorCached === VENDOR_ASSETS.length });
    })());
  }
});
