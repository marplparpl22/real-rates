/* Service Worker.
 * Есть сеть — берём из сети (новая версия приложения и курсы видны с первого запуска) и обновляем копию в кэше.
 * Сети нет или она не ответила за 4 секунды — отдаём сохранённую копию: приложение работает офлайн.
 */
var CACHE = 'rr-v8';
var SHELL = ['./', 'index.html', 'style.css', 'engine.js', 'app.js', 'rates.json', 'manifest.webmanifest',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'];
var NET_TIMEOUT_MS = 4000;

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE)
    .then(function (c) { return c.addAll(SHELL.map(function (u) { return new Request(u, { cache: 'reload' }); })); })
    .then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k !== CACHE; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  var key = new Request(url.pathname);                 // без ?t=… — одна запись на файл
  var fromCache = function () {
    return caches.match(key).then(function (hit) { return hit || caches.match(e.request, { ignoreSearch: true }); });
  };
  var net = fetch(e.request, { cache: 'no-cache' }).then(function (r) {
    if (r.ok) { var copy = r.clone(); caches.open(CACHE).then(function (c) { c.put(key, copy); }); }
    return r;
  });
  var timeout = new Promise(function (_, reject) { setTimeout(reject, NET_TIMEOUT_MS); });
  e.respondWith(Promise.race([net, timeout]).catch(function () {
    return fromCache().then(function (hit) { return hit || net; });
  }));
});
