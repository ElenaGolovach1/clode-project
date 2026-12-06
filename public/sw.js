// Service worker: с ним Chrome предлагает установить приложение, а без сети вместо ошибки браузера открывается сохранённая страница.
// Перехватываем только открытие страниц; видео, чат, файлы и поиск всегда идут напрямую в сеть.
const CACHE = 'hiki-v1';
const SHELL = ['/', '/manifest.json', '/icon.svg', '/icon-192.png', '/apple-touch-icon.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))));
  self.clients.claim();
});

self.addEventListener('fetch', (e) => {
  if (e.request.mode !== 'navigate') return;
  // Сначала сеть: после обновления сайта зритель сразу получает новую версию. Сохранённая — только когда сети нет.
  e.respondWith(fetch(e.request).then((r) => {
    if (r.ok && new URL(e.request.url).pathname === '/') {
      const copy = r.clone();
      e.waitUntil(caches.open(CACHE).then((c) => c.put('/', copy)));
    }
    return r;
  }).catch(() => caches.match('/')));
});
