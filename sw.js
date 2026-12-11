/*
 * Service worker: guarda os arquivos do app no aparelho para funcionar sem internet.
 *
 * IMPORTANTE: ao publicar uma versão nova, altere VERSAO aqui E VERSAO_APP em js/app.js.
 * É a mudança deste arquivo que faz o celular baixar a versão nova.
 */
const VERSAO = '0.7.0';
const CACHE = 'leitor-cartoes-' + VERSAO;

const ARQUIVOS = [
  './',
  'index.html',
  'css/app.css',
  'js/layout.js',
  'js/omr.js',
  'js/db.js',
  'js/qacademico.js',
  'js/app.js',
  'manifest.webmanifest',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
];

// cache: 'reload' busca cada arquivo direto do servidor, sem usar o cache HTTP do
// navegador (o GitHub Pages permite guardar arquivos por até 10 minutos).
self.addEventListener('install', (ev) => {
  ev.waitUntil(caches.open(CACHE).then((c) => c.addAll(ARQUIVOS.map((u) => new Request(u, { cache: 'reload' })))));
});

self.addEventListener('activate', (ev) => {
  ev.waitUntil(
    caches.keys()
      .then((nomes) => Promise.all(nomes.filter((n) => n.startsWith('leitor-cartoes-') && n !== CACHE).map((n) => caches.delete(n))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', (ev) => {
  if (ev.data === 'atualizar') self.skipWaiting();
});

// Primeiro o que está guardado; se não houver, busca na rede.
self.addEventListener('fetch', (ev) => {
  const req = ev.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  ev.respondWith(
    caches.match(req, { ignoreSearch: true }).then((salvo) => salvo || fetch(req).catch(() => caches.match('index.html')))
  );
});
