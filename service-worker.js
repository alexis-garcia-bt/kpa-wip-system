/**
 * KPA WIP · Service Worker
 * Solo guarda en caché el "cascarón" estático (logo e íconos) para que la app sea instalable.
 * - /api/*  -> SIEMPRE red (nunca caché): el inventario y los movimientos son en tiempo real.
 * - index.html / navegación -> red primero; la copia en caché solo se usa si no hay conexión.
 * - Otros archivos propios (íconos, logo, manifest) -> red primero, caché como respaldo.
 * Al cambiar algo de este archivo, sube VERSION para limpiar cachés anteriores.
 */
const VERSION = 'kpa-wip-v1';
const SHELL = [
    '/',
    '/manifest.json',
    '/logo-kpa.png?v=2',
    '/icons/icon-192.png',
    '/icons/icon-512.png',
    '/icons/apple-touch-icon.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(VERSION)
            .then((cache) => cache.addAll(SHELL))
            .catch(() => { /* Sin red al instalar: no bloquea la instalación */ })
            .then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;                 // POST/PUT/DELETE: directo a la red

    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;  // CDNs y API externa: el navegador decide
    if (url.pathname.startsWith('/api/')) return;     // Datos en vivo: nunca caché

    // Red primero; si responde bien, se actualiza la copia. Sin red, se usa la copia guardada.
    event.respondWith(
        fetch(req)
            .then((res) => {
                if (res.ok && res.type === 'basic') {
                    const copia = res.clone();
                    caches.open(VERSION).then((cache) => cache.put(req, copia));
                }
                return res;
            })
            .catch(() => caches.match(req).then((hit) => hit || (req.mode === 'navigate' ? caches.match('/') : Response.error())))
    );
});
