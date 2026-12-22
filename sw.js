// Bump this version with each public deployment. An update waits for old tabs
// to close rather than swapping code during a live shooting session.
const CACHE = 'archery-counter-v1';
const FILES = ['./', 'index.html', 'app.js', 'session.js', 'capture.js', 'detector.js', 'audio-worklet.js', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png'];
const URLS = FILES.map(file => new URL(file, self.registration.scope).href);
self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(URLS)));
});
self.addEventListener('activate', event => {
  event.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(key => key.startsWith('archery-counter-') && key !== CACHE).map(key => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || !URLS.includes(event.request.url)) return;
  event.respondWith(caches.open(CACHE).then(async cache => (await cache.match(event.request)) || fetch(event.request)));
});
