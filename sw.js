// Отдаёт игры, расшифровывая их на лету: в репозитории и в кэше всё лежит зашифрованным.
const SHELL = 'ws-shell-82d1066b79';
const BLOBS = 'ws-blobs';
const FILES = ['./', 'index.html', 'app.js', 'style.css', 'manifest.json', 'icon.svg', 'icon-180.png', 'supabase.js'];
const TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', txt: 'text/plain; charset=utf-8', svg: 'image/svg+xml',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  mp3: 'audio/mpeg', ogg: 'audio/ogg', wav: 'audio/wav', m4a: 'audio/mp4', mp4: 'video/mp4', webm: 'video/webm',
  woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', ico: 'image/x-icon', wasm: 'application/wasm',
};

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))));
  self.skipWaiting();
});

self.addEventListener('activate', (e) => e.waitUntil(caches.keys()
  .then((keys) => Promise.all(keys.filter((k) => k.startsWith('ws-shell-') && k !== SHELL).map((k) => caches.delete(k))))
  .then(() => clients.claim())));

function record(id) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('wave-studio', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const get = open.result.transaction('kv').objectStore('kv').get('game:' + id);
      get.onsuccess = () => { open.result.close(); resolve(get.result); };
      get.onerror = () => reject(get.error);
    };
  });
}

async function game(rel, range) {
  const [, id, ...rest] = rel.split('/');
  const name = rest.map(decodeURIComponent).join('/') || 'index.html';
  const known = await record(id);
  if (!known) return new Response('Нет доступа', { status: 403 });
  const blob = Object.hasOwn(known.files, name) ? known.files[name] : null;
  if (!blob) return new Response('Нет такого файла', { status: 404 });
  const url = new URL('d/' + blob, self.registration.scope).href;
  const cache = await caches.open(BLOBS);
  let response = await cache.match(url);
  if (!response) {
    response = await fetch(url);
    if (!response.ok) return new Response('Не скачалось', { status: 502 });
    await cache.put(url, response.clone());
  }
  const data = new Uint8Array(await response.arrayBuffer());
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: new TextEncoder().encode(`${id}/${name}`) },
    known.key, data.subarray(12));
  const type = TYPES[name.split('.').pop().toLowerCase()] || 'application/octet-stream';
  const headers = { 'Content-Type': type, 'Cache-Control': 'no-store' };
  // видео и звук Safari просит кусками
  const part = range?.match(/^bytes=(\d+)-(\d*)$/);
  if (!part) return new Response(plain, { headers });
  const from = Number(part[1]), to = Math.min(part[2] ? Number(part[2]) : plain.byteLength - 1, plain.byteLength - 1);
  return new Response(plain.slice(from, to + 1), { status: 206,
    headers: { ...headers, 'Content-Range': `bytes ${from}-${to}/${plain.byteLength}`, 'Accept-Ranges': 'bytes' } });
}

// оболочка и списки: сначала сеть (чтобы отзыв ключа действовал сразу), без сети — кэш
async function shell(request) {
  const cache = await caches.open(SHELL);
  const saved = await cache.match(request.url, { ignoreSearch: true });
  const network = fetch(request.url, { cache: 'no-cache' }).then(async (fresh) => {
    if (fresh.ok) await cache.put(request.url, fresh.clone());
    return fresh;
  });
  if (!saved) return network;
  // сеть бывает не мёртвой, а бесконечно медленной: ждём недолго и открываем сохранённое
  return Promise.race([network.catch(() => saved), new Promise((r) => setTimeout(r, 4000, saved))]);
}

async function kept(request) {
  const cache = await caches.open('ws-face-1.7.15');
  const saved = await cache.match(request);
  if (saved) return saved;
  const fresh = await fetch(request);
  if (fresh.ok) await cache.put(request, fresh.clone());
  return fresh;
}

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  const scope = new URL(self.registration.scope);
  if (url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname) || e.request.method !== 'GET') return;
  const rel = url.pathname.slice(scope.pathname.length);
  if (rel.startsWith('play/')) e.respondWith(game(rel, e.request.headers.get('range')));
  else if (rel.startsWith('face/')) e.respondWith(kept(e.request));
  else if (!rel.startsWith('d/')) e.respondWith(shell(e.request));
});
