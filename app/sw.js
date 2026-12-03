const CACHE_NAME = 'smartcane-pwa-v6';
// Separate cache for the detector runtime and model weights (tens of MB).
// It is kept across app-shell version bumps so phones don't re-download it.
const VISION_CACHE = 'smartcane-vision-v1';

const ASSETS = [
  './',
  './index.html',
  './styles.css',
  './core.js',
  './vision.js',
  './app.js',
  './manifest.json',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

// Hosts serving version-pinned detector files (ONNX Runtime, TF.js, COCO-SSD
// scripts and weights). Their URLs never change content, so cache-first is safe.
const VISION_HOSTS = new Set([
  'cdn.jsdelivr.net',
  'storage.googleapis.com',
  'tfhub.dev',
  'www.kaggle.com'
]);

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(ASSETS))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME && key !== VISION_CACHE)
          .map((key) => caches.delete(key))
      )
    )
  );
  self.clients.claim();
});

function isCustomModelRequest(url) {
  return url.origin === self.location.origin && url.pathname.includes('/models/');
}

function isCacheable(response) {
  // Opaque (no-CORS) responses report status 0 and can't be validated.
  return response && response.status === 200 && response.type !== 'opaque';
}

// Network-first so local/deployed app updates appear immediately, with offline fallback.
async function networkFirst(request) {
  try {
    const response = await fetch(request);
    if (isCacheable(response)) {
      const copy = response.clone();
      caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
    }
    return response;
  } catch (err) {
    const cached = await caches.match(request);
    if (cached) return cached;
    throw err;
  }
}

// Cache-first for large detector files: download once, then load instantly and offline.
async function cacheFirst(request) {
  const cache = await caches.open(VISION_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (isCacheable(response)) {
    await cache.put(request, response.clone());
  }
  return response;
}

function sameVersion(a, b) {
  for (const name of ['etag', 'last-modified', 'content-length']) {
    const va = a.get(name);
    const vb = b.get(name);
    if (va && vb) return va === vb;
  }
  // No validators to compare: keep the cached copy rather than re-downloading.
  return true;
}

// After serving a cached custom model, cheaply check (HEAD) whether a newer
// model was deployed; if so, refresh the cache for the next camera start.
async function revalidateModel(request, cached) {
  try {
    const head = await fetch(request.url, { method: 'HEAD', cache: 'no-cache' });
    if (!head.ok || sameVersion(head.headers, cached.headers)) return;
    const fresh = await fetch(request.url, { cache: 'no-cache' });
    if (isCacheable(fresh)) {
      const cache = await caches.open(VISION_CACHE);
      await cache.put(request, fresh);
    }
  } catch (_) {
    // Offline or server unreachable: keep using the cached model.
  }
}

async function customModelFile(event) {
  const { request } = event;
  const cache = await caches.open(VISION_CACHE);
  const cached = await cache.match(request);
  if (cached) {
    event.waitUntil(revalidateModel(request, cached));
    return cached;
  }
  const response = await fetch(request);
  if (isCacheable(response)) {
    await cache.put(request, response.clone());
  }
  return response;
}

// vision.js probes for the model with HEAD; answer from the cache when offline
// so the custom model is still chosen instead of falling back to COCO-SSD.
async function headWithOfflineFallback(request) {
  try {
    return await fetch(request);
  } catch (err) {
    const cached = await caches.match(request.url);
    if (!cached) throw err;
    return new Response(null, { status: cached.status, headers: cached.headers });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method === 'HEAD' && isCustomModelRequest(url)) {
    event.respondWith(headWithOfflineFallback(request));
    return;
  }

  if (request.method !== 'GET') return;

  if (VISION_HOSTS.has(url.hostname)) {
    event.respondWith(cacheFirst(request));
  } else if (isCustomModelRequest(url)) {
    event.respondWith(customModelFile(event));
  } else {
    event.respondWith(networkFirst(request));
  }
});
