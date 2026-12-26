'use strict';

const cacheName = 'pharmacy-shell-v9';
const publicShell = [
  '/offline.html', '/manifest.webmanifest', '/assets/board.css', '/assets/pwa.js',
  '/assets/icon-192.png', '/assets/icon-512.png', '/assets/icon-maskable-512.png',
];
const appearanceAssets = new Map([
  ['/assets/heroui.css', /^text\/css\b/],
  ['/assets/theme.js', /^(?:text|application)\/javascript\b/],
  ['/assets/product.css', /^text\/css\b/],
  ['/assets/icons.svg', /^image\/svg\+xml\b/],
  ['/assets/product.js', /^(?:text|application)\/javascript\b/],
  ['/assets/conversation.js', /^(?:text|application)\/javascript\b/],
  ['/assets/admin.js', /^(?:text|application)\/javascript\b/],
  ...[400, 500, 600, 700].map(weight => ['/assets/plex-arabic-' + weight + '.woff2', /^font\/woff2\b/]),
]);
const boardShell = [
  '/', '/assets/board.js', '/assets/work.js', '/assets/shortages.js',
  '/assets/device-push.js', '/assets/chime.wav',
];

async function saveShell(cache, path, response) {
  if (!response.ok || response.redirected || response.headers.get('X-App-Shell') !== '1') return;
  const mime = appearanceAssets.get(path);
  if (mime && !mime.test(response.headers.get('Content-Type') || '')) return;
  await cache.put(path, response.clone());
}

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await Promise.all(publicShell.map(async path => {
      const response = await fetch(path, { cache: 'reload' });
      if (!response.ok || response.redirected || response.headers.get('X-App-Shell') !== '1') {
        throw new Error('Shell file unavailable');
      }
      await cache.put(path, response);
    }));
    // Styling is available offline without making worker installation depend on fonts.
    await Promise.allSettled([...appearanceAssets.keys()].map(async path => {
      const response = await fetch(path, { cache: 'reload' });
      await saveShell(cache, path, response);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if (name.startsWith('pharmacy-shell-') && name !== cacheName) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

self.addEventListener('message', event => {
  if (event.data !== 'warm-board-shell') return;
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await Promise.all([...boardShell, '/assets/product.js', '/assets/admin.js', '/assets/conversation.js'].map(async path => {
      const response = await fetch(path, { cache: 'no-store', credentials: 'same-origin' });
      await saveShell(cache, path, response);
    }));
  })().catch(() => {}));
});

async function shellRequest(request, path, navigation) {
  const cache = await caches.open(cacheName);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetch(request, { signal: controller.signal });
    if (![502, 503, 504].includes(response.status)) {
      if (path) await saveShell(cache, path, response).catch(() => {});
      return response;
    }
  } catch {
    // The browser can still be online while the app server is unreachable.
  } finally {
    clearTimeout(timeout);
  }
  return (path && await cache.match(path)) ||
    (navigation && await cache.match('/offline.html')) || Response.error();
}

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;
  const navigation = request.mode === 'navigate' && ['/', '/login', '/admin'].includes(url.pathname);
  const asset = !url.search && url.pathname !== '/' &&
    ([...publicShell, ...boardShell].includes(url.pathname) || appearanceAssets.has(url.pathname));
  if (!navigation && !asset) return;
  const path = asset || url.pathname === '/' ? url.pathname : null;
  event.respondWith(shellRequest(request, path, navigation));
});

function notificationUrl(value) {
  if (value === '/#settings-page?panel=channels') return value;
  return typeof value === 'string' &&
    /^\/\?(?:ticket=[1-9]\d{0,9}|task=[1-9]\d{0,9}#tasks-page|handover=[1-9]\d{0,9}#handover-page)$/.test(value)
    ? value : '/';
}

self.addEventListener('push', event => {
  let data;
  try { data = event.data?.json(); } catch {}
  event.waitUntil(self.registration.showNotification('الصيدلية', {
    body: typeof data?.body === 'string' ? data.body : 'عندك تنبيه جديد',
    data: { url: notificationUrl(data?.url) },
    icon: '/assets/icon-192.png',
    lang: 'ar',
    dir: 'rtl',
  }));
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  event.waitUntil((async () => {
    const target = new URL(notificationUrl(event.notification.data?.url), self.location.origin);
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const current = windows.find(client => client.url === target.href) ||
      windows.find(client => new URL(client.url).pathname === '/');
    if (current) {
      try {
        if (current.url === target.href) {
          current.postMessage({ type: 'open-notification' });
          return await current.focus();
        }
        const opened = await current.navigate(target.href);
        if (opened) return await opened.focus();
      } catch {}
    }
    return self.clients.openWindow(target.href);
  })());
});
