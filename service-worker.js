'use strict';

/* キャッシュ名はアプリ固有の接頭辞 + バージョン。
   HTML/JS/CSS/JSON はネットワーク優先で更新を取り込み、
   オフライン時はキャッシュへ落とす。アイコンはキャッシュ優先。 */
const CACHE_PREFIX = 'quiz-zukan-';
const CACHE_NAME = CACHE_PREFIX + 'v10'; // 0.4.0 報酬カード・ゲージ
const ASSETS = [
  './',
  'index.html',
  'style.css',
  'app.js',
  'images.js',
  'cards.js',
  'questions.json',
  'manifest.webmanifest',
  'icon.svg',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(ASSETS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

function isNetworkFirst(request, url) {
  if (request.mode === 'navigate') return true;
  return /\.(html|js|css|json|webmanifest)$/.test(url.pathname);
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;

  if (isNetworkFirst(event.request, url)) {
    event.respondWith(
      fetch(event.request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)));
        }
        return response;
      }).catch(() => caches.match(event.request).then((cached) => {
        if (cached) return cached;
        if (event.request.mode === 'navigate') return caches.match('index.html');
        throw new Error('offline');
      }))
    );
    return;
  }

  event.respondWith(
    caches.match(event.request).then((cached) => {
      if (cached) return cached;
      return fetch(event.request).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy)));
        }
        return response;
      });
    })
  );
});
