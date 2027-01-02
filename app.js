'use strict';
// Wave Studio: вход по ключу, проекты, сейвы, чат с Финном и браузер на Mac.
const $ = (id) => document.getElementById(id);
const utf8 = new TextEncoder();
const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (bytes) => { let s = ''; for (const b of new Uint8Array(bytes)) s += String.fromCharCode(b); return btoa(s); };
const aesKey = (b64, uses = ['decrypt']) => crypto.subtle.importKey('raw', fromB64(b64), 'AES-GCM', false, uses);

// ---------- хранилище на этом устройстве (ключи лежат неизвлекаемыми) ----------
function db(mode, run) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('wave-studio', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('kv');
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('kv', mode);
      const result = run(tx.objectStore('kv'));
      tx.oncomplete = () => { open.result.close(); resolve(result?.result); };
      tx.onerror = () => reject(tx.error);
    };
  });
}
const idbGet = (k) => db('readonly', (s) => s.get(k));
const idbPut = (k, v) => db('readwrite', (s) => s.put(v, k));
const idbDel = (k) => db('readwrite', (s) => s.delete(k));
const idbKeys = () => db('readonly', (s) => s.getAllKeys());

// ---------- ключ ----------
const normalizeKey = (text) => String(text).toUpperCase().replace(/^\s*WAVE/, '')
  .replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');

async function deriveKek(text, salt, iterations) {
  const base = await crypto.subtle.importKey('raw', utf8.encode(normalizeKey(text)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt: fromB64(salt), iterations },
    base, { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
}

async function openSlot(kek, slots) {
  for (const slot of slots) {
    const data = fromB64(slot);
    try {
      const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12) }, kek, data.subarray(12));
      return JSON.parse(new TextDecoder().decode(plain));
    } catch { /* чужой слот */ }
  }
  return null;
}

async function fetchJson(name) {
  const r = await fetch(name, { cache: 'no-store' });
  if (!r.ok) throw new Error(r.status);
  return r.json();
}

// ---------- что доступно ----------
let games = [];      // карточки: {id, name, kind: web|doc|link|info, emoji, logo, about, section, tags, status, entry, key, files}
let slot = null;     // {supabase, remote} из своего слота
let unlocked = false;

// запись, по которой service worker расшифровывает файлы проекта; заводится, только когда проект запускают
const keep = async (g) => idbPut('game:' + g.id, { key: await aesKey(g.key), files: g.files });

async function remember(slotData, publicGames) {
  const all = new Map();
  for (const g of publicGames) all.set(g.id, g);
  for (const g of slotData?.games || []) all.set(g.id, g);
  for (const key of await idbKeys()) {
    if (!key.startsWith('game:')) continue;
    if (all.has(key.slice(5))) await keep(all.get(key.slice(5)));
    else await idbDel(key);
  }
  games = [...all.values()];
  slot = slotData ? { supabase: slotData.supabase, remote: slotData.remote || null } : null;
  unlocked = !!slotData;
  // пульт, ключи команд и список закрытых проектов хозяина на диск не кладём
  await idbPut('catalog', ownerKek ? { games: [], slot: null } : { games, slot });
  // то, что больше не нужно (обновилось или отозвано), из кэша убираем
  const used = new Set(games.flatMap((g) => Object.values(g.files)));
  const cache = await caches.open('ws-blobs');
  for (const request of await cache.keys()) if (!used.has(request.url.split('/').pop())) await cache.delete(request);
}

async function forget() {
  for (const key of await idbKeys()) await idbDel(key);
  await caches.delete('ws-blobs');
}

async function refresh() {
  hasLock = !!await idbGet('lock');
  if (pending || (hasLock && !ownerKek)) return setup();  // пока не вошёл, скачанное не трогаем
  try {
    const [keys, open] = await Promise.all([fetchJson('keys.json'), fetchJson('public.json')]);
    const kek = ownerKek || await idbGet('kek');
    let mine = kek ? await openSlot(kek, keys.slots) : null;
    // вход хозяина без кода, фразы и лица (остался от прежних версий) не принимаем
    const bare = !ownerKek && !!(mine?.remote || mine?.root);
    if (kek && (!mine || bare)) {
      await forget();
      ownerKek = mine = null;
      hasLock = false;
      $('keyError').textContent = 'Вход больше не действует, включи его заново с Mac.';
    }
    await remember(mine, open.games);
  } catch {
    const saved = await idbGet('catalog');  // нет сети: то, что было в прошлый раз
    if (saved && !ownerKek) { games = saved.games; slot = saved.slot; unlocked = !!slot || !!ownerKek; }
  }
  setup();
}

function setup() {
  const gate = pending ? 'new' : hasLock && !ownerKek ? 'open' : null;
  $('gateForm').hidden = !gate;
  $('gateAgain').hidden = gate !== 'new';
  $('phraseRow').hidden = true;
  if (gate === 'open') idbGet('lock').then((lock) => { $('phraseRow').hidden = !lock || lock.v === 2; });
  $('gateGo').textContent = gate === 'new' ? 'Запомнить этот браузер' : 'Войти';
  $('lockNote').textContent = gate === 'new' ? 'Задай код (можно тот же, что в Финне), потом покажи лицо.'
    : gate ? 'Код и лицо.' : 'Всё здесь зашифровано. Свой вход включается с Mac.';
  $('outBtn').hidden = gate !== 'open';
  $('guestBtn').hidden = !!gate;
  if (gate) $('keyForm').hidden = true;
  $('passBtn').hidden = !(ownerKek && slot?.remote);
  $('keyBtn').textContent = unlocked ? 'Выйти' : 'Войти';
  $('finnBtn').hidden = !slot?.remote;
  $('webBtn').hidden = !slot?.remote;
  if (!slot?.remote) { webStop(); $('web').hidden = true; warmed = false; }  // вышли — страницу убираем
  startAccount();
  if (slot?.remote) webWarm().catch(() => { warmed = false; });
  $('lock').hidden = !gate && (unlocked || games.length > 0);
  $('lockClose').hidden = !!gate || !games.length;
  render();
}

$('keyForm').onsubmit = async (e) => {
  e.preventDefault();
  const button = e.target.querySelector('button');
  button.disabled = true;
  $('keyError').textContent = '';
  try {
    const keys = await fetchJson('keys.json');
    const kek = await deriveKek($('keyInput').value, keys.salt, keys.iterations);
    const found = await openSlot(kek, keys.slots);
    if (!found) { $('keyError').textContent = 'Ключ не подошёл.'; return; }
    if (found.root || found.remote) { $('keyError').textContent = 'Это не гостевой ключ.'; return; }
    await idbPut('kek', kek);
    $('keyInput').value = '';
    await refresh();
  } catch { $('keyError').textContent = 'Нет связи. Для первого входа нужен интернет.'; }
  finally { button.disabled = false; }
};
$('guestBtn').onclick = () => { $('keyForm').hidden = false; $('keyInput').focus(); };
$('keyBtn').onclick = async () => {
  if (!unlocked) { $('lock').hidden = false; return; }
  if (!confirm('Выйти и убрать скачанное с этого устройства? Сейвы останутся.')) return;
  await forget();
  location.reload();
};
$('lockClose').onclick = () => { $('lock').hidden = true; };

// ---------- вход хозяина: код и лицо ----------
// Вход лежит в кэше этого браузера, зашифрованный кодом. Лицо — замок на самой странице.
const random = (n) => crypto.getRandomValues(new Uint8Array(n));
// так читалась фраза: нужна только чтобы один раз перевести браузер, запомненный по-старому
const normPhrase = (text) => text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const TRIES = 5;
let ownerKek = null;  // ключ слота хозяина: только в памяти и только после всех проверок
let pending = null;   // пришёл по ссылке с Mac и ещё не запомнен
let hasLock = false;  // этот браузер уже запомнен
let vault = null;     // открытый вход из кэша: чтобы дописать туда код Финна, если он другой
let askCode = false;  // Mac не принял код этого браузера: один раз спросить код Финна

const importKek = (b64) => crypto.subtle.importKey('raw', fromB64(b64), 'AES-GCM', false, ['decrypt']);

async function wrapKey(pin, salt, phrase) {
  const base = await crypto.subtle.importKey('raw', utf8.encode(phrase ? pin + '\n' + phrase : pin), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 },
    base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

// лицо: модели лежат рядом, камера никуда ничего не отправляет
let faceModels = null;
function loadFace() {
  return faceModels ||= new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'face/face-api.js';
    script.onload = resolve;
    script.onerror = reject;
    document.head.append(script);
  }).then(() => Promise.all(['tinyFaceDetector', 'faceLandmark68Net', 'faceRecognitionNet'].map((n) => faceapi.nets[n].loadFromUri('face'))))
    .catch((error) => { faceModels = null; throw new Error('Не скачалась проверка лица: ' + (error.message || 'нет сети')); });
}
// первый прогон готовит видеокарту: в приложении на Mac это до минуты, и окно всё это время не отвечает.
// Делаем его заранее на пустой картинке, чтобы он не съел срок, отведённый на само лицо
let faceReady = false;
async function warmFace(say) {
  if (faceReady) return;
  say('Готовлю проверку лица. В первый раз это до минуты, окно может замереть…');
  await new Promise((r) => setTimeout(r, 150));  // надпись должна успеть появиться
  const blank = document.createElement('canvas');
  blank.width = 640;
  blank.height = 480;
  await faceapi.detectSingleFace(blank, new faceapi.TinyFaceDetectorOptions({ inputSize: 320 }));
  await faceapi.nets.faceLandmark68Net.detectLandmarks(blank);
  await faceapi.nets.faceRecognitionNet.computeFaceDescriptor(blank);
  faceReady = true;
}
// насколько повёрнута голова: нос относительно середины между глазами
const turn = (p) => (p[30].x - (p[36].x + p[45].x) / 2) / (p[45].x - p[36].x);
const distance = (a, b) => Math.hypot(...a.map((v, i) => v - b[i]));

async function scanFace(say) {
  say('Включаю камеру…');
  const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, facingMode: 'user' } });
  const video = $('camera');
  try {
    video.srcObject = stream;
    video.hidden = false;
    $('orb').hidden = true;
    await video.play();
    await loadFace();
    await warmFace(say);
    const options = new faceapi.TinyFaceDetectorOptions({ inputSize: 320 });
    const straight = [];
    for (const end = Date.now() + 30000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
      const found = await faceapi.detectSingleFace(video, options).withFaceLandmarks().withFaceDescriptor();
      if (!found) { say('Не вижу лицо: посмотри в камеру.'); continue; }
      const side = Math.abs(turn(found.landmarks.positions));
      if (straight.length < 5) {
        say('Смотри прямо…');
        if (side < 0.12) straight.push(found.descriptor);
      } else {
        say('Теперь поверни голову в сторону.');  // живое лицо поворачивается, фото — нет
        const face = [...straight[0]].map((_, i) => straight.reduce((sum, d) => sum + d[i], 0) / straight.length);
        if (side > 0.25 && distance(face, found.descriptor) < 0.65) return face;
      }
    }
    throw new Error('Лицо проверить не получилось.');
  } finally {
    stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    video.hidden = true;
    $('orb').hidden = false;
  }
}

async function enter(kek) {
  ownerKek = kek;
  $('gateForm').reset();
  $('gateMsg').textContent = '';
  await refresh();
}

async function rememberBrowser(pin, say) {
  const face = await scanFace(say);
  const salt = random(16);
  vault = { salt, key: await wrapKey(pin, salt), secret: { kek: pending, face, code: pin } };
  await saveVault();
  await idbDel('kek');
  await idbDel('tries');
  const kek = await importKek(pending);
  pending = null;
  await enter(kek);
}

async function saveVault() {
  const iv = random(12);
  const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, vault.key, utf8.encode(JSON.stringify(vault.secret)));
  await idbPut('lock', { v: 2, salt: vault.salt, iv, data });
}

// код для команд: тот, что вошёл (или код Финна, если Mac однажды его спросил)
const code = (field) => askCode ? $(field).value : vault?.secret.code;
function refusedCode() {
  askCode = true;
  $('pin').hidden = $('webPin').hidden = $('detailPin').hidden = false;
}
async function codeWorked(used) {
  if (!askCode || !vault) return;
  askCode = false;
  $('pin').hidden = $('webPin').hidden = $('detailPin').hidden = true;
  vault.secret.code = used;
  await saveVault();
}

// неверная попытка: после пяти вход на этом устройстве стирается
async function miss(why) {
  const tries = (await idbGet('tries') || 0) + 1;
  if (tries >= TRIES) {
    await forget();
    hasLock = false;
    setup();
    throw new Error('Пять неверных попыток: вход в этом браузере стёрт. Включи заново с Mac.');
  }
  await idbPut('tries', tries);
  throw new Error(`${why} Осталось попыток: ${TRIES - tries}.`);
}

async function unlock(pin, say) {
  const phrase = normPhrase($('gatePhrase').value);
  const lock = await idbGet('lock');
  let secret, key;
  try {
    key = await wrapKey(pin, lock.salt, lock.v === 2 ? '' : phrase);
    secret = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: lock.iv }, key, lock.data)));
  } catch { return miss(lock.v === 2 ? 'Код не тот.' : 'Код или фраза не те.'); }
  const face = await scanFace(say);
  if (distance(face, secret.face) > 0.5) return miss('Лицо не узнал.');
  await idbDel('tries');
  vault = { salt: lock.salt, key, secret: { code: pin, ...secret } };
  if (lock.v !== 2) {  // дальше без фразы
    vault.key = await wrapKey(pin, lock.salt);
    await saveVault();
  }
  await enter(await importKek(secret.kek));
}

$('gateForm').onsubmit = async (e) => {
  e.preventDefault();
  const say = (text) => { $('gateMsg').textContent = text; };
  const pin = $('gatePin').value;
  if (!/^\d{4}$/.test(pin)) return say('Нужен код из четырёх цифр.');
  if (pending && pin !== $('gateAgain').value) return say('Коды не совпали.');
  if (!$('phraseRow').hidden && !$('gatePhrase').value.trim()) return say('В последний раз введи фразу.');
  $('gateGo').disabled = true;
  say('Проверяю…');
  try {
    await (pending ? rememberBrowser : unlock)(pin, say);
  } catch (error) {
    say(error.name === 'NotAllowedError' ? 'Камера не разрешена.' : error.message);
  } finally { $('gateGo').disabled = false; }
};
$('outBtn').onclick = async () => {
  if (!confirm('Стереть вход в этом браузере? Включить снова можно только с Mac.')) return;
  await forget();
  location.reload();
};

// всё для переезда: код из Supabase и файл с секретом. Сам секрет никто не видит и не вводит
async function bits(algorithm, material, extra) {
  const base = await crypto.subtle.importKey('raw', material, algorithm, false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: algorithm, hash: 'SHA-256', ...extra }, base, 256));
}

async function prepareMove(ownerKey) {
  const material = utf8.encode(normalizeKey(ownerKey));
  const derived = (label) => bits('HKDF', material, { salt: utf8.encode('finn'), info: utf8.encode(label) });
  const token = [...await derived('finn-mac-token')].map((b) => b.toString(16).padStart(2, '0')).join('');
  const codeKey = await crypto.subtle.importKey('raw', await derived('finn-code'), 'AES-GCM', false, ['decrypt']);
  const open = async (data, extra) => crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.subarray(0, 12), ...extra }, codeKey, data.subarray(12));
  const get = async (name) => {
    const data = await rpc('finn_get', { p_token: token, p_name: name });
    if (!data) throw new Error('В Supabase нет копии кода.');
    return fromB64(data);
  };
  const { parts } = JSON.parse(new TextDecoder().decode(await open(await get('code'))));
  const chunks = [];
  for (const name of parts) chunks.push(await get(name));
  const bundle = await open(new Uint8Array(await new Blob(chunks).arrayBuffer()), { additionalData: utf8.encode('finn-code') });
  const keys = await fetchJson('keys.json');
  $('fileCode').href = URL.createObjectURL(new Blob([bundle]));
  $('filePrivate').href = URL.createObjectURL(new Blob([JSON.stringify({ ownerKey, salt: keys.salt }, null, 1)]));
  $('files').hidden = false;
}

const dropFiles = () => {
  for (const id of ['fileCode', 'filePrivate']) { URL.revokeObjectURL($(id).href); $(id).removeAttribute('href'); }
};
$('passBtn').onclick = () => { $('passMsg').textContent = ''; $('files').hidden = true; $('pass').showModal(); };
$('passClose').onclick = () => $('pass').close();
$('pass').onclose = dropFiles;
$('passGo').onclick = async () => {
  $('passGo').disabled = true;
  try {
    $('passMsg').textContent = 'Достаю код…';
    const keys = await fetchJson('keys.json');
    await prepareMove((await openSlot(ownerKek, keys.slots)).root);
    $('passMsg').textContent = 'Скачай оба файла.';
  } catch (error) {
    $('passMsg').textContent = error.message;
  } finally { $('passGo').disabled = false; }
};

// ---------- игры ----------
const blobUrl = (name) => new URL('d/' + name, location.href).href;

async function haveBlobs() {
  const cache = await caches.open('ws-blobs');
  return new Set((await cache.keys()).map((r) => r.url.split('/').pop()));
}
// что нажимается на карточке
function action(g, have) {
  if (g.kind === 'link') return 'Открыть сайт';
  if (g.kind === 'doc') return 'Читать';
  if (g.kind === 'info') return '';
  const names = Object.values(g.files);
  const count = names.filter((n) => have.has(n)).length;
  if (count < names.length) return count ? 'Обновить' : 'Скачать';
  return !g.section || g.section === 'игры' ? 'Играть' : 'Открыть';
}

async function launch(g, button) {
  if (g.kind === 'link') return window.open(g.url, '_blank', 'noopener');
  button.disabled = true;
  try {
    if (g.kind === 'doc') await read(g);
    else {
      await download(g, button);
      await keep(g);
      await play(g);
    }
    button.textContent = action(g, await haveBlobs());
  } catch { button.textContent = 'Нет сети'; }
  finally { button.disabled = false; }
}

async function download(game, button) {
  const cache = await caches.open('ws-blobs');
  const queue = Object.values(game.files);
  const total = queue.length;
  let done = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let name = queue.shift(); name; name = queue.shift()) {
      if (!await cache.match(blobUrl(name))) {
        const r = await fetch(blobUrl(name));
        if (!r.ok) throw new Error(r.status);
        await cache.put(blobUrl(name), r);
      }
      button.textContent = Math.round(++done / total * 100) + '%';
    }
  }));
}

// ---------- карточки и фильтры ----------
const filter = { text: '', section: '', status: '', hidden: false };
const ORDER = ['web', 'link', 'doc', 'info'];
const searched = (g) => [g.name, g.about, g.section, g.status, ...(g.tags || [])].join(' ').toLowerCase();

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function icon(g) {
  const box = el('div', 'ico');
  if (g.logo?.startsWith('data:image/')) {
    const img = el('img');
    img.src = g.logo;
    img.alt = '';
    box.append(img);
  } else box.textContent = g.emoji;
  return box;
}
function actionButton(g, have) {
  const label = action(g, have);
  if (!label) return null;
  const button = el('button', 'solid-btn', label);
  button.type = 'button';
  button.onclick = async (e) => { e.stopPropagation(); await launch(g, button); };
  return button;
}

let drawing = 0;
async function render() {
  const mine = ++drawing;
  const have = await haveBlobs();
  if (mine !== drawing) return;
  const cards = [...games].sort((a, b) => ORDER.indexOf(a.kind || 'web') - ORDER.indexOf(b.kind || 'web')).map((g) => {
    const card = el('div', 'card');
    card.tabIndex = 0;
    card.dataset.id = g.id;
    const name = el('h2', '', g.name);
    const note = el('small', '', [g.status, g.open && slot?.remote ? 'открыт всем' : ''].filter(Boolean).join(' · '));
    card.append(icon(g), name, note);
    const button = actionButton(g, have);
    if (button) card.append(button);
    card.onclick = () => showDetail(g);
    card.onkeydown = (e) => { if (e.key === 'Enter' && e.target === card) showDetail(g); };
    return card;
  });
  cards.push(el('p', 'empty'));
  $('grid').replaceChildren(...cards);
  const listed = games.filter((g) => !g.hidden);
  chips('sections', 'section', listed.map((g) => g.section));
  chips('statuses', 'status', listed.map((g) => g.status));
  const away = games.length - listed.length;  // скрытые видит только хозяин
  if (!away) filter.hidden = false;
  $('hiddenChip').hidden = !away;
  $('hiddenChip').textContent = filter.hidden ? '← все проекты' : `скрытые: ${away}`;
  $('filters').hidden = games.length < 2 && !away;
  applyFilter();
}

function chips(id, key, values) {
  const all = [...new Set(values.filter(Boolean))].sort();
  if (!all.includes(filter[key])) filter[key] = '';
  $(id).replaceChildren(...(all.length ? ['', ...all] : []).map((value) => {
    const chip = el('button', 'chip' + (filter[key] === value ? ' on' : ''), value || 'все');
    chip.type = 'button';
    chip.onclick = () => { filter[key] = value; chips(id, key, values); applyFilter(); };
    return chip;
  }));
}

function applyFilter() {
  const byId = new Map(games.map((g) => [g.id, g]));
  let count = 0;
  for (const card of $('grid').querySelectorAll('.card')) {
    const g = byId.get(card.dataset.id);
    const show = !!g && !!g.hidden === filter.hidden && (!filter.section || g.section === filter.section) && (!filter.status || g.status === filter.status)
      && searched(g).includes(filter.text);
    card.hidden = !show;
    if (show) count++;
  }
  const empty = $('grid').querySelector('.empty');
  if (!empty) return;
  empty.hidden = count > 0;
  empty.textContent = games.length ? 'Ничего не нашлось.' : 'Здесь пока ничего не открыто.';
}
$('hiddenChip').onclick = () => { filter.hidden = !filter.hidden; filter.section = filter.status = ''; render(); };
$('search').oninput = () => { filter.text = $('search').value.trim().toLowerCase(); applyFilter(); };

// ---------- один проект: описание, теги, статус ----------
let chosen = null;

async function showDetail(g) {
  chosen = g;
  $('detailMsg').textContent = '';
  const have = await haveBlobs();
  const badges = el('div', 'badges');
  for (const text of [g.section, g.status]) if (text) badges.append(el('span', 'badge', text));
  const tags = el('div', 'badges');
  for (const tag of g.tags || []) {
    const chip = el('button', 'chip', '#' + tag);
    chip.type = 'button';
    chip.onclick = () => { $('search').value = tag; filter.text = tag.toLowerCase(); $('detail').hidden = true; applyFilter(); };
    tags.append(chip);
  }
  const parts = [icon(g), el('h2', '', g.name), badges, el('p', 'about', g.about || 'Описания пока нет: Финн напишет его в свободное время.'), tags];
  if (g.checked) parts.push(el('p', 'hint', 'Проверка на ошибки: ' + g.checked));
  const button = actionButton(g, have);
  if (button) parts.push(button);
  if (slot?.remote) parts.push(access(g));
  $('detailName').textContent = g.name;
  $('detailBody').replaceChildren(...parts);
  $('detail').hidden = false;
}
$('detailClose').onclick = () => { $('detail').hidden = true; render(); };

// ---------- сейвы (так же, как было в хабе: те же имена, старые сейвы подхватываются) ----------
let sb = null, user = null, current = null, before = null;
const service = (k) => k === 'list' || k === 'vers' || k.startsWith('hubsave:') || k.startsWith('sb-') || k.startsWith('ws:');
const snapshot = () => {
  const all = {};
  for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (!service(k)) all[k] = localStorage.getItem(k); }
  return all;
};
const getSave = (id) => JSON.parse(localStorage['hubsave:' + id] || 'null');
const setSave = (id, v) => { localStorage['hubsave:' + id] = JSON.stringify(v); };

async function push(id) {
  const local = getSave(id);
  if (!sb || !user || !local) return;
  try { await sb.from('saves').upsert({ user_id: user.id, game_id: id, data: local.data, updated_at: local.t }); } catch { /* без сети */ }
}

async function pull(id) {  // новее побеждает
  if (!sb || !user) return;
  try {
    const { data: remote } = await sb.from('saves').select('data,updated_at').eq('game_id', id).maybeSingle();
    const local = getSave(id);
    if (remote && (!local || new Date(remote.updated_at) > new Date(local.t))) {
      for (const [k, v] of Object.entries(remote.data)) if (!service(k)) localStorage.setItem(k, v);
      setSave(id, { t: remote.updated_at, data: remote.data });
    } else if (local && (!remote || new Date(local.t) > new Date(remote.updated_at))) await push(id);
  } catch { /* без сети */ }
}

async function play(game) {
  if (navigator.onLine) await Promise.race([pull(game.id), new Promise((r) => setTimeout(r, 3000))]);
  current = game;
  before = snapshot();
  $('frame').src = `play/${game.id}/${game.entry}`;
  document.body.classList.add('playing');
}

$('exit').onclick = () => {
  if (current) {
    const now = snapshot(), changed = {};
    for (const k in now) if (before[k] !== now[k]) changed[k] = now[k];
    if (Object.keys(changed).length) {
      const local = getSave(current.id);
      setSave(current.id, { t: new Date().toISOString(), data: { ...(local ? local.data : {}), ...changed } });
      push(current.id);
    }
    current = null;
  }
  $('frame').src = 'about:blank';
  document.body.classList.remove('playing');
  render();
};

function startAccount() {
  if (sb || !slot?.supabase || !window.supabase) return;
  sb = window.supabase.createClient(slot.supabase.url, slot.supabase.anonKey);
  sb.auth.onAuthStateChange((_, session) => {
    user = session ? session.user : null;
    if (user) games.forEach((g) => getSave(g.id) && pull(g.id));
  });
}
// ---------- команды Mac (кнопки проектов): уходят зашифрованными и ждут, пока он заберёт ----------
let commandKey = null;

async function rpc(name, body) {
  const { url, anonKey, token } = slot.remote;
  const r = await fetch(`${url}/rest/v1/rpc/${name}`, {
    method: 'POST', headers: { apikey: anonKey, Authorization: 'Bearer ' + anonKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ p_token: token, ...body }),
  });
  if (!r.ok) throw new Error((await r.json().catch(() => ({}))).message || r.status);
  return r.status === 204 ? null : r.json();
}

async function encrypt(value) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, commandKey, utf8.encode(JSON.stringify(value)));
  const all = new Uint8Array(12 + sealed.byteLength);
  all.set(iv);
  all.set(new Uint8Array(sealed), 12);
  return toB64(all);
}
async function decrypt(text) {
  const data = fromB64(text);
  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12) }, commandKey, data.subarray(12));
  return JSON.parse(new TextDecoder().decode(plain));
}

// команда уходит зашифрованной вместе с кодом: без него Mac её не выполнит
async function sendCommand(command) {
  const id = toB64(crypto.getRandomValues(new Uint8Array(16)));
  return rpc('finn_send', { p_data: await encrypt({ id, t: Date.now(), ...command }) });
}

// ---------- чат с Финном: те же разговоры, что в окне на Mac ----------
const talk = { line: null, ready: false, chats: [], chat: null, epoch: '', after: 0, turn: null, note: '', waiting: [] };

function bubble(kind, text) {
  const div = el('div', 'msg ' + kind);
  if (kind === 'finn') div.append(...markdown(text || '', '\n'));
  else div.textContent = text || '';
  return div;
}
function greeting() {
  const box = el('div', 'hello');
  box.append(el('span', 'big-orb'), el('p', '', 'Привет! Это Финн. Чем помочь?'));
  return box;
}
const down = () => { $('log').scrollTop = $('log').scrollHeight; };
function append(node) {
  $('log').querySelector('.hello')?.remove();
  $('log').insertBefore(node, $('log').querySelector('.status'));
}

// Проценты есть всегда. Пишет команда сама — берём её число. Нет — оцениваем по тому, сколько такая же
// шла раньше, а для новой — по обещанию в подписи («≈40 с»). До конца оценка не доходит до 100.
function expectedMs(key, what) {
  const known = JSON.parse(localStorage.finnDurations || '{}')[key];
  if (known) return known;
  const said = String(what || '').match(/[≈~]\s*(\d+)\s*(с|мин)/);
  return said ? said[1] * (said[2] === 'мин' ? 60000 : 1000) : 30000;
}
function rememberTime(key, ms) {
  if (!key || ms < 3000) return;  // повтор истории приходит мгновенно, это не длительность
  const all = JSON.parse(localStorage.finnDurations || '{}');
  const old = all[key];
  delete all[key];
  all[key] = Math.round(old ? (old + ms) / 2 : ms);
  localStorage.finnDurations = JSON.stringify(Object.fromEntries(Object.entries(all).slice(-100)));
}
// «45%», «≈60% · осталось 0:18» — что показать у полосы
function progressOf(passed, expected, written) {
  if (written !== null) return { percent: written, text: Math.round(written) + '%' };
  const late = passed >= expected;
  const percent = late ? 90 + 9 * (1 - Math.exp(-(passed - expected) / expected)) : 90 * passed / expected;
  const left = Math.ceil((expected - passed) / 1000);
  return { percent, text: '≈' + Math.floor(percent) + '% · ' + (late ? 'вот-вот' : 'осталось ' + Math.floor(left / 60) + ':' + String(left % 60).padStart(2, '0')) };
}
// команда идёт дольше трёх секунд — у неё своя карточка с полосой
const jobs = new Map(), LONG_MS = 3000;
const passed = (ms) => Math.floor(ms / 60000) + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0');
function drawJobs() {
  for (const job of jobs.values()) {
    const time = Date.now() - job.since;
    if (time < LONG_MS) continue;
    if (!job.node) {
      job.node = el('div', 'job');
      const bar = el('div', 'tool-bar');
      bar.append(el('i'));
      job.node.append(el('b', '', job.what || 'Выполняю команду'), bar, el('small'));
      append(job.node);
      down();
    }
    const [, bar, note] = job.node.children, progress = progressOf(time, expectedMs(job.key, job.what), job.percent);
    bar.firstChild.style.width = progress.percent + '%';
    note.textContent = (job.bg ? 'идёт в фоне' : 'выполняется') + ' · ' + progress.text;
  }
}
setInterval(drawJobs, 500);
function endJob(id, error) {
  const job = jobs.get(id);
  if (!job) return;
  jobs.delete(id);
  if (!error) rememberTime(job.key, Date.now() - job.since);
  if (!job.node) return;
  const [, bar, note] = job.node.children;
  bar.firstChild.style.width = '100%';
  job.node.classList.add(error ? 'bad' : 'done');
  note.textContent = (error ? 'не вышло' : 'готово') + ' · ' + passed(Date.now() - job.since);
}

// строка «что сейчас делает»
const DOING = { Bash: 'Выполняю', Read: 'Читаю', Edit: 'Правлю', Write: 'Пишу', Grep: 'Ищу', Glob: 'Ищу', WebSearch: 'Ищу в интернете', WebFetch: 'Читаю сайт' };
function status(note) {
  if (note !== undefined) talk.note = note;
  const busy = talk.waiting.length || talk.chats.find((c) => c.id === talk.chat)?.working;
  let line = $('log').querySelector('.status');
  if (!busy) { line?.remove(); talk.note = ''; return; }
  if (!line) {
    line = el('div', 'msg finn wait status');
    line.append(el('span', 'dots'), el('span'));
    $('log').querySelector('.hello')?.remove();
    $('log').append(line);
  }
  line.lastChild.textContent = talk.note || 'Финн думает…';
  paint();
}

// что Финн делает на самом деле: курсивом что, под ним сама команда или файл и чем кончилось;
// по нажатию — всё целиком вместе с ответом
const lineOf = (text, last) => { const lines = String(text || '').split('\n').filter((l) => l.trim()); return (last ? lines.at(-1) : lines[0]) || ''; };
const actionRow = (id) => $('log').querySelector(`[data-tool="${CSS.escape(id)}"]`);
function addAction(data) {
  if (data.draft || actionRow(data.id)) return;
  const row = el('details', 'act'), head = el('summary');
  row.dataset.tool = data.id;
  const name = DOING[data.name] || data.name.replace(/^mcp__(.+?)__/, '$1: ');
  head.append(el('i', '', data.what ? `${name}: ${data.what}` : name), el('code', '', lineOf(data.code)), el('small'));
  row.append(head);
  if (data.code) row.append(el('pre', '', data.code));
  const agent = data.parent && $('log').querySelector(`[data-agent="${CSS.escape(data.parent)}"]`);
  if (agent) agent.append(row);
  else append(row);
}
function actionOut(id, out, error) {
  const row = actionRow(id);
  if (!row) return;
  if (error !== undefined) row.classList.add(error ? 'bad' : 'done');
  if (!out) return;
  let full = row.querySelector('pre.out');
  if (!full) row.append(full = el('pre', 'out'));
  full.textContent = out;
  row.querySelector('summary small').textContent = '→ ' + lineOf(out, true);
}

function show(event, data, live) {
  if (event === 'user') {
    talk.turn = null;
    talk.waiting.shift();
    append(bubble('user', data.text));
  } else if (event === 'taken') talk.turn = null;  // ответ на добавленное вдогонку — отдельно
  else if (event === 'delta') {
    if (!talk.turn) { talk.turn = { node: bubble('finn', ''), text: '' }; append(talk.turn.node); }
    talk.turn.text += data.text;
    talk.turn.node.replaceChildren(...markdown(talk.turn.text, '\n'));
    if (live) speakMore(data.text);
  } else if (event === 'tool_start') {
    if (!data.parent) talk.turn = null;  // что Финн скажет дальше — под действием
    if (live) { speakMore('\n'); narrate(data); }
    if (data.name === 'Bash' && !data.parent && !data.draft) jobs.set(data.id, { what: data.what, key: data.key, bg: data.bg, since: Date.now(), percent: null, node: null });
    if (data.name === 'Agent' && !data.parent) {
      let agent = $('log').querySelector(`[data-agent="${CSS.escape(data.id)}"]`);
      if (!agent) {
        agent = el('div', 'agent');
        agent.dataset.agent = data.id;
        agent.append(el('b'), el('small'));
        append(agent);
      }
      if (data.what) agent.firstChild.textContent = data.what;
    } else if (data.parent) addAction(data);  // действия помощника — внутри его карточки
    else status(`${DOING[data.name] || data.name}${data.what ? ': ' + data.what : '…'}`);
    if (data.name !== 'Agent' && !data.parent) addAction(data);
  } else if (event === 'tool_output') {
    if (jobs.has(data.id)) jobs.get(data.id).percent = data.percent;
    actionOut(data.id, data.out);
  } else if (event === 'tool_end' || event === 'tool_bg_done') {
    actionOut(data.id, data.out, data.error);
    // у фоновой команды конец вызова — ещё не конец работы
    if (event === 'tool_bg_done' || data.error || !jobs.get(data.id)?.bg) endJob(data.id, data.error);
    const agent = $('log').querySelector(`[data-agent="${CSS.escape(data.id)}"]`);
    if (agent) { agent.classList.add(data.error ? 'bad' : 'done'); agent.querySelector('small').textContent = data.error ? 'не вышло' : 'готово'; }
    else if (talk.note) status('');
  } else if (event === 'question') ask(data);
  else if (event === 'answered') $('log').querySelector(`[data-question="${CSS.escape(data.id)}"] .options`)?.remove();
  else if (event === 'error') { append(bubble('finn bad', data.message)); if (live) speakMore('Что-то пошло не так, смотри в чате.\n'); }
  else if (event === 'done') { talk.turn = null; talk.note = ''; if (live) speakMore('\n'); }
}

// Финн спрашивает: варианты кнопками
function ask({ id, questions }) {
  const box = el('div', 'msg finn');
  box.dataset.question = id;
  const answers = {};
  for (const q of questions) {
    box.append(el('p', '', q.question));
    const options = el('div', 'options chips');
    for (const option of q.options || []) {
      const button = el('button', 'chip', option.label);
      button.type = 'button';
      button.title = option.description || '';
      button.onclick = () => {
        answers[q.question] = option.label;
        for (const other of options.children) other.classList.toggle('on', other === button);
        if (Object.keys(answers).length === questions.length) talk.line.send({ type: 'answer', id, answers });
      };
      options.append(button);
    }
    box.append(options);
  }
  append(box);
  if (voice) $('voiceScreen').hidden = true;  // кнопки с вариантами должны быть видны
  if (voice) speakMore(questions.map((q) => `${q.question} ${(q.options || []).map((o) => o.label).join(', ')}.`).join(' ') + '\n');
}

function drawTabs() {
  const list = talk.chats.map((c) => {
    const tab = el('button', 'tab' + (c.id === talk.chat ? ' on' : '') + (c.working ? ' busy' : ''), c.title);
    tab.type = 'button';
    tab.onclick = () => openChat(c.id);
    return tab;
  });
  const add = el('button', 'tab add', '+');
  add.type = 'button';
  add.title = 'Новый разговор';
  add.onclick = () => talk.line.send({ type: 'new' });
  list.push(add);
  if (talk.chats.length > 1) {
    const close = el('button', 'tab add', '×');
    close.type = 'button';
    close.title = 'Закрыть этот разговор';
    close.onclick = () => {
      if (!confirm('Закрыть этот разговор? Всё, что в нём выполняется, остановится.')) return;
      talk.line.send({ type: 'close', chat: talk.chat });
      talk.chat = null;
    };
    list.push(close);
  }
  $('tabs').replaceChildren(...list);
}

function openChat(id) {
  talk.chat = id;
  localStorage['ws:chat'] = id;
  talk.epoch = '';
  talk.after = 0;
  talk.turn = null;
  talk.note = '';
  talk.waiting = [];
  jobs.clear();
  $('log').replaceChildren(greeting());
  drawTabs();
  talk.line.send({ type: 'watch', chat: id });
}
const rewatch = () => talk.ready && talk.line.send({ type: 'watch', chat: talk.chat, epoch: talk.epoch, after: talk.after });

function receive(m) {
  const line = talk.line;
  if (m.session !== line.session && m.for !== line.session) return;
  clearTimeout(line.hello);
  line.heard = Date.now();
  if (m.type === 'gone') return reconnect();
  if (m.type === 'refused') {
    talk.line = null;
    if (/^Код неверный/.test(m.text)) { refusedCode(); $('sendError').textContent = 'Код этого браузера не совпал с кодом Финна: введи код Финна и отправь ещё раз.'; }
    else $('sendError').textContent = m.text;
    return;
  }
  if (m.type === 'error') { $('sendError').textContent = m.text; if (voice) { voice.sent = 0; resume(voice); } return; }
  if (m.type === 'sound') return sound(m);
  if (m.type === 'preview' || m.type === 'download') {
    const whole = joinParts(m);
    if (whole) (m.type === 'preview' ? gotPreview : gotDownload)(whole);
    return;
  }
  if (m.type === 'heard') return heard(m);
  if (m.type === 'accept') return voice && preaccept(voice, m.phrase);
  if (m.type === 'voice') { if (voice) voice.ready = true; return paint(); }
  if (m.type === 'ready') {
    talk.ready = true;
    codeWorked(line.pin);
    $('macState').textContent = 'на связи';
    $('sendError').textContent = '';
    talk.chats = m.chats;
    const saved = Number(localStorage['ws:chat']);
    openChat((talk.chats.find((c) => c.id === saved) || talk.chats.at(-1)).id);
    line.resolve();
  } else if (m.type === 'opened') openChat(m.chat);
  else if (m.type === 'events') {
    talk.chats = m.chats;
    if (!m.chats.some((c) => c.id === talk.chat)) return openChat((m.chats.find((c) => c.id === m.chat) || m.chats.at(-1)).id);
    if (m.chat !== talk.chat) return drawTabs();
    if (m.reset) { $('log').replaceChildren(); talk.turn = null; jobs.clear(); }
    talk.epoch = m.epoch;
    if (m.next !== undefined) talk.after = m.next;
    for (const [event, data] of m.events) show(event, data, !m.reset);
    if (!$('log').childElementCount) $('log').append(greeting());
    status();
    drawTabs();
    down();
  }
}

// открывает зашифрованный канал и здоровается; ждёт, пока Mac ответит
function connect() {
  if (talk.line) return talk.line.opened;
  const pin = code('pin');
  if (!/^\d{4}$/.test(pin)) { refusedCode(); return Promise.reject(new Error('Введи код Финна из четырёх цифр.')); }
  talk.ready = false;
  const line = talk.line = { session: toB64(crypto.getRandomValues(new Uint8Array(16))), n: 0, pin, heard: Date.now() };
  line.opened = new Promise((resolve, reject) => {
    line.resolve = resolve;
    const fail = () => { if (talk.line === line) talk.line = null; $('macState').textContent = 'Mac не отвечает'; reject(new Error('Mac не отвечает: он спит, выключен или служба не запущена.')); };
    line.hello = setTimeout(fail, 15000);
    (async () => {
      const raw = await crypto.subtle.importKey('raw', fromB64(slot.remote.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      const mark = new Uint8Array(await crypto.subtle.sign('HMAC', raw, utf8.encode('chat-channel')));
      const key = await aesKey(slot.remote.key, ['encrypt', 'decrypt']);
      if (!sb) sb = window.supabase.createClient(slot.remote.url, slot.remote.anonKey);
      line.channel = sb.channel('finn-c-' + [...mark].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32));
      let sending = Promise.resolve();
      const post = async (message) => {
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode('chat-in') }, key,
          utf8.encode(JSON.stringify({ ...message, session: line.session, n: ++line.n, t: Date.now() })));
        const all = new Uint8Array(12 + sealed.byteLength);
        all.set(iv);
        all.set(new Uint8Array(sealed), 12);
        line.channel.send({ type: 'broadcast', event: 'in', payload: { d: toB64(all) } });
      };
      line.send = (message) => (sending = sending.then(() => post(message)).catch(() => {}));
      let order = Promise.resolve();  // расшифровка не должна менять порядок сообщений
      line.channel.on('broadcast', { event: 'out' }, ({ payload }) => {
        order = order.then(async () => {
          const data = fromB64(payload.d);
          const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: utf8.encode('chat-out') }, key, data.subarray(12));
          if (talk.line === line) receive(JSON.parse(new TextDecoder().decode(plain)));
        }).catch(() => {});
      }).subscribe((state) => { if (state === 'SUBSCRIBED' && !line.n) line.send({ type: 'hello', pin }); });
    })().catch(fail);
  });
  line.opened.catch(() => {});
  return line.opened;
}
// служба на Mac перезапустилась или связь молча оборвалась: здороваемся заново и досылаем то, что пропало
let reconnecting = false;
async function reconnect() {
  if (reconnecting || !talk.ready) return;
  reconnecting = true;
  const lost = [...talk.waiting];
  talk.waiting = [];
  while (voice || !$('finn').hidden) {  // пока разговор нужен, не сдаёмся: без этого приложение глохло насовсем
    await hangUp();
    try { await connect(); break; } catch (error) {
      $('sendError').textContent = error.message;
      sb.realtime.disconnect();  // следующая попытка — по новому соединению
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  reconnecting = false;
  if (!talk.ready) return;
  $('sendError').textContent = '';
  if (voice) toMac({ type: 'voice', on: true });
  for (const text of lost) await say(text);
}
async function hangUp() {
  if (!talk.line) return;
  clearTimeout(talk.line.hello);
  const { channel } = talk.line;
  talk.line = null;
  talk.ready = false;
  for (const chat of talk.chats) chat.working = false;  // старое «думаю» больше не правда
  if (channel) await sb.removeChannel(channel);  // дождаться: иначе новый канал окажется тем же, умершим
}

async function say(text) {
  await connect();
  // ответ на вопрос Финна тоже идёт обычным сообщением
  talk.waiting.push(text);
  status('');
  down();
  await talk.line.send({ type: 'say', chat: talk.chat, message: text });
}

$('finnBtn').onclick = () => {
  $('finn').hidden = false;
  if (!$('log').childElementCount) $('log').replaceChildren(greeting());
  if (talk.ready && talk.line.channel.state === 'joined') return rewatch();
  $('macState').textContent = 'соединяюсь…';
  hangUp().then(connect).catch((error) => { $('sendError').textContent = error.message; });
};
$('finnClose').onclick = () => { voiceOff(); closePreview(); $('finn').hidden = true; };
// Mac отвечает на каждое «ты тут?». Долго молчит — соединение мёртвое, поднимаем новое
setInterval(() => {
  if (!talk.ready || (!voice && ($('finn').hidden || document.hidden))) return;
  if (Date.now() - talk.line.heard > 25000) return reconnect();
  talk.line.send({ type: 'ping' });
}, 10000);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !$('finn').hidden) rewatch(); });

$('send').onsubmit = async (e) => {
  e.preventDefault();
  const text = $('text').value.trim();
  if (!text) return;
  $('text').value = '';
  $('sendError').textContent = '';
  try { await say(text); }
  catch (error) { $('text').value = text; $('sendError').textContent = error.message; }
};
// Enter отправляет; на телефоне это перевод строки, там есть кнопка
$('text').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || matchMedia('(pointer: coarse)').matches) return;
  e.preventDefault();
  $('send').requestSubmit();
});

// ---------- результат сбоку от чата: код, игра, документ, картинка ----------
const viewList = [];  // показанное, новое в конце
let viewAt = -1, viewEditing = null;
const viewChunks = new Map();
function joinParts(m) {  // большое приходит частями, по порядку
  const id = m.type + m.key;
  if (m.i === 0 || !viewChunks.has(id)) viewChunks.set(id, []);
  viewChunks.get(id)[m.i] = m.data;
  if (m.i + 1 < m.of) return null;
  const whole = viewChunks.get(id).join('');
  viewChunks.delete(id);
  return JSON.parse(whole);
}
function gotPreview(view) {
  let i = viewList.findIndex((v) => v.key === view.key);
  const same = i >= 0 && i === viewAt;
  if (i >= 0) viewList[i] = view;
  else { viewList.push(view); if (viewList.length > 12) viewList.shift(); i = viewList.length - 1; }
  viewAt = i;
  if (viewEditing && same) return;  // под руками не перерисовываем
  viewEditing = null;
  openPreview();
  $('voiceScreen').hidden = true;  // результат должно быть видно и в голосовом разговоре
}
function gotDownload(file) {
  const link = Object.assign(el('a'), { href: URL.createObjectURL(new Blob([fromB64(file.data)])), download: file.name });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}
function openPreview() {
  $('preview').hidden = false;
  $('finn').classList.add('split');
  $('previewBtn').hidden = false;
  drawPreview();
}
function closePreview() {
  $('preview').hidden = true;
  $('finn').classList.remove('split');
  $('previewBody').replaceChildren();  // игра не должна идти за закрытой панелью
  viewEditing = null;
}
function drawPreview() {
  const view = viewList[viewAt];
  if (!view || $('preview').hidden) return;
  $('previewTitle').textContent = view.title;
  $('previewPrev').hidden = $('previewNext').hidden = viewList.length < 2;
  $('previewPrev').disabled = viewAt === 0;
  $('previewNext').disabled = viewAt === viewList.length - 1;
  $('previewMode').hidden = view.kind !== 'html' && view.kind !== 'text';
  $('previewMode').textContent = view.source ? 'Результат' : 'Код';
  $('previewWord').hidden = $('previewPdf').hidden = view.kind !== 'doc';
  $('previewCopy').hidden = view.kind === 'doc' || view.kind === 'image';
  const body = $('previewBody');
  body.className = 'preview-body ' + view.kind;
  if (view.kind === 'image') body.replaceChildren(Object.assign(el('img'), { src: view.data, alt: view.title }));
  else if (view.kind === 'doc') drawDoc(body, view);
  else if (view.kind === 'html' && !view.source) {
    const frame = el('iframe');
    frame.setAttribute('sandbox', 'allow-scripts allow-pointer-lock allow-modals');  // без доступа к самому Wave Studio
    frame.title = view.title;
    frame.srcdoc = view.run;
    body.replaceChildren(frame);
    frame.onload = () => frame.focus();
  } else if (view.kind === 'text' && !view.source) {
    const box = el('div', 'docbody');
    box.append(...markdown(view.code, '\n'));
    body.replaceChildren(box);
  } else body.replaceChildren(el('pre', 'code', view.code));
}
function drawDoc(body, view) {
  const box = el('div', 'docbody');
  const change = (ops) => toMac({ type: 'docedit', id: view.id, ops });
  for (const block of view.blocks) box.append(docBlock(block, change));
  const add = el('button', 'ghost-btn', '+ Добавить');
  add.onclick = () => editDocBlock(add, '', (md) => { if (md.trim()) change([{ op: 'insert_after', block: 'end', markdown: md }]); });
  box.append(add);
  body.replaceChildren(box);
}
function docBlock(block, change) {
  const node = el('div', 'block');
  const check = block.md.match(/^\s*[-*+]\s+\[([ xX])\]\s+(.*)/);
  if (block.img) node.append(Object.assign(el('img'), { src: block.img, alt: '' }));
  else if (check) {
    const tick = Object.assign(el('input'), { type: 'checkbox', checked: check[1] !== ' ' });
    tick.onclick = () => change([{ op: 'replace', block: block.id, markdown: `- [${tick.checked ? 'x' : ' '}] ${check[2]}` }]);
    const label = el('div');
    label.append(...markdown(check[2]));
    node.classList.add('check');
    node.append(tick, label);
  } else if (/^\s*\|/.test(block.md)) {
    const table = el('table');
    for (const line of block.md.split('\n').filter((l) => !/^\s*\|[\s|:-]+\|?\s*$/.test(l))) {
      const row = el('tr');
      for (const cell of line.trim().replace(/^\||\|$/g, '').split('|')) {
        const td = el(table.childElementCount ? 'td' : 'th');
        td.append(...(markdown(cell.trim())[0]?.childNodes || []));
        row.append(td);
      }
      table.append(row);
    }
    node.append(table);
  } else node.append(...markdown(block.md, '\n'));
  node.onclick = (e) => {
    if (e.target.closest('a, input')) return;
    editDocBlock(node, block.md, (md) => {
      if (md !== block.md) change([md.trim() ? { op: 'replace', block: block.id, markdown: md } : { op: 'delete', block: block.id }]);
    });
  };
  return node;
}
// нажал на блок — правишь его текст; ушёл или ⌘Enter — сохранилось, Esc — отмена
function editDocBlock(node, md, done) {
  if (viewEditing) return;
  const area = viewEditing = el('textarea', 'block-edit');
  area.value = md;
  area.rows = Math.min(20, md.split('\n').length + 1);
  node.replaceWith(area);
  area.focus();
  const finish = (save) => {
    if (viewEditing !== area) return;
    viewEditing = null;
    area.replaceWith(node);
    if (save) done(area.value);
    drawPreview();
  };
  area.onblur = () => finish(true);
  area.onkeydown = (e) => {
    if (e.key === 'Escape') finish(false);
    else if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) finish(true);
  };
}
$('previewBtn').onclick = () => ($('preview').hidden ? openPreview() : closePreview());
$('previewClose').onclick = closePreview;
$('previewPrev').onclick = () => { viewAt--; viewEditing = null; drawPreview(); };
$('previewNext').onclick = () => { viewAt++; viewEditing = null; drawPreview(); };
$('previewMode').onclick = () => { viewList[viewAt].source = !viewList[viewAt].source; drawPreview(); };
$('previewCopy').onclick = () => navigator.clipboard?.writeText(viewList[viewAt].code).then(() => { $('previewCopy').textContent = 'Скопировано'; setTimeout(() => { $('previewCopy').textContent = 'Копировать'; }, 1500); });
$('previewWord').onclick = () => toMac({ type: 'docexport', id: viewList[viewAt].id, format: 'docx' });
$('previewPdf').onclick = () => toMac({ type: 'docexport', id: viewList[viewAt].id, format: 'pdf' });

// ---------- голосовой чат: устройство слушает и играет звук, распознаёт и говорит Mac ----------
const PAUSE = 3, EARLY = 0.3;  // тишина, после которой фраза кончена; распознавать начинаем раньше
const SILENCE = 'data:audio/wav;base64,UklGRiYAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQIAAAAAAA==';
// микрофон отдаёт звук кусками по 2048 отсчётов
const WORKLET = `registerProcessor('ear', class extends AudioWorkletProcessor {
  constructor() { super(); this.part = new Float32Array(2048); this.n = 0; }
  process(inputs) {
    for (const v of inputs[0][0] || []) {
      this.part[this.n++] = v;
      if (this.n === 2048) { this.port.postMessage(this.part.slice()); this.n = 0; }
    }
    return true;
  }
});`;
let voice = null;
// внутри приложения «Wave Studio» — мост к нему: по этим сообщениям живёт кружок поверх других программ
const native = (message) => window.webkit?.messageHandlers?.finn?.postMessage(message);
const toMac = (message) => talk.line?.send?.(message);

function mulaw(value) {
  let x = Math.max(-32635, Math.min(32635, Math.round(value * 32767)));
  const sign = x < 0 ? 0x80 : 0;
  x = Math.abs(x) + 0x84;
  let exponent = 7;
  for (let mask = 0x4000; !(x & mask) && exponent > 0; mask >>= 1) exponent--;
  return ~(sign | exponent << 4 | (x >> (exponent + 3)) & 0x0f) & 0xff;
}
// из частоты микрофона в 16 кГц
function shrink(v, part) {
  const step = v.ctx.sampleRate / 16000, out = [];
  for (const sample of part) {
    v.sum += sample; v.count++;
    if (++v.at >= step) { v.at -= step; out.push(mulaw(v.sum / v.count)); v.sum = v.count = 0; }
  }
  return Uint8Array.from(out);
}
function ship(v, extra) {
  const phrase = v.phrase, length = phrase.out.reduce((n, p) => n + p.length, 0);
  const all = new Uint8Array(length);
  phrase.out.reduce((at, p) => { all.set(p, at); return at + p.length; }, 0);
  phrase.out = [];
  toMac({ type: 'audio', phrase: phrase.id, data: toB64(all), chat: talk.chat, speaking: phrase.over, ...extra });
}

// где в звуке человек: начало и конец фразы
function hearPart(v, part) {
  if (voice !== v || !v.ready) return;
  const seconds = part.length / v.ctx.sampleRate;
  // средняя из пяти последних громкостей: одиночные всплески шума комнаты тишину не прерывают
  v.recent.push(Math.sqrt(part.reduce((n, x) => n + x * x, 0) / part.length));
  if (v.recent.length > 5) v.recent.shift();
  const level = [...v.recent].sort((a, b) => a - b)[v.recent.length >> 1];
  // шум комнаты: вниз сразу, вверх постепенно. Пока звучит сам голос фразы, почти стоит, чтобы речь не приняли за шум
  const voiced = v.phrase && level > v.phrase.peak * 0.45;
  v.floor = Math.max(0.0005, Math.min(0.02, level < v.floor ? level : v.floor * (voiced ? 1.003 : 1.04)));
  const playing = !!v.playing;
  // пока говорит Финн, порог выше: остатки эха не должны его перебивать. Внутри фразы тишина — это заметно
  // тише самого голоса: иначе шум комнаты (микрофон сам его усиливает) тянул бы фразу бесконечно
  const base = playing && !v.held ? Math.max(0.018, v.floor * 3.2) : Math.max(0.0055, v.floor * 2.5);  // слышим и тихую речь
  if (v.phrase) v.phrase.peak = Math.max(v.phrase.peak * 0.995, level);
  const loud = level > (v.phrase ? Math.max(base, v.phrase.peak * 0.3) : base);
  const sound = shrink(v, part);
  let phrase = v.phrase;
  if (!phrase) {
    v.pre.push(sound);
    if (v.pre.length > 12) v.pre.shift();
    v.loud = loud && Date.now() > v.deaf ? v.loud + seconds : 0;
    if (v.loud < (playing ? 0.15 : 0.12)) return;
    phrase = v.phrase = { id: ++v.phrases, out: v.pre, silent: 0, length: v.loud, sent: 0, checked: false, over: playing, peak: level, voiced: v.loud };
    v.pre = [];
    v.loud = 0;
    if (playing) v.player.volume = 0.2;  // сразу тише; если это и правда речь, а не эхо, ниже замолчит
    return;
  }
  phrase.out.push(sound);
  phrase.length += seconds;
  if (loud) { phrase.silent = 0; phrase.checked = false; phrase.voiced += seconds; if (v.accepted === phrase.id) v.accepted = 0; }
  if (phrase.over && !v.held && v.playing && phrase.voiced >= 0.6) { v.held = true; v.player.pause(); }
  else phrase.silent += seconds;
  if (phrase.silent >= PAUSE || phrase.length > 150) {
    ship(v, { end: true, fresh: !phrase.checked });  // шум это или речь, решит распознавание на Mac
    v.sent = v.ended = Date.now();
    v.phrase = null;
    v.last = phrase.id;
    if (v.accepted === phrase.id) accept(v, phrase.id);
  } else if (!phrase.checked && phrase.silent >= EARLY) { phrase.checked = true; phrase.sent = phrase.length; ship(v, { check: true }); }
  else if (phrase.length - phrase.sent >= 0.5) { phrase.sent = phrase.length; ship(v); }
}

// Mac ещё в тишине сообщил, что фраза принята
function preaccept(v, id) {
  v.accepted = id;
  if (v.last === id && !v.phrase) accept(v, id);
}
// конец слушанья: сигнал, прежняя речь сброшена
function accept(v, id) {
  if (v.done === id) return;
  v.done = id;
  hush();
  chime(v);
  v.measure = v.ended;
}
// сигнал «дослушал»: ровно секунда, но на слух короткий — четыре ноты перебором, которые сразу тают
function chime(v) {
  const now = v.ctx.currentTime;
  [523.25, 659.25, 783.99, 1046.5].forEach((pitch, i) => {
    const at = now + i * 0.08, tone = v.ctx.createOscillator(), level = v.ctx.createGain();
    tone.frequency.value = pitch;
    level.gain.setValueAtTime(0.0001, at);
    level.gain.exponentialRampToValueAtTime(0.07, at + 0.015);
    level.gain.exponentialRampToValueAtTime(0.0001, now + 1);
    tone.connect(level).connect(v.ctx.destination);
    tone.start(at);
    tone.stop(now + 1);
  });
  v.quiet = Date.now() + 1000;  // ответ — сразу после сигнала
  v.deaf = Date.now() + 700;    // сам сигнал за речь не принимаем
}

// ----- речь Финна -----
function speakMore(text) {
  if (!voice) return;
  voice.buffer += text;
  let found;
  while ((found = voice.buffer.match(/^[\s\S]*?([.!?…](?=\s)|\n)/))) {
    voice.buffer = voice.buffer.slice(found[0].length);
    const line = found[0].trim();
    if (line.startsWith('```')) voice.code = !voice.code;
    else if (!voice.code && !line.startsWith('|')) utter(line);
  }
}
// в голосе Финн говорит, что делает, — если только что не сказал это сам
const NARRATE = { Read: 'Читаю файл', Edit: 'Правлю код', Write: 'Записываю файл', Grep: 'Ищу в файлах', Glob: 'Ищу в файлах',
  WebSearch: 'Ищу в интернете', WebFetch: 'Читаю сайт', Agent: 'Отдаю это помощнику' };
function narrate(data) {
  const v = voice;
  if (!v || data.parent || data.draft || v.clips.size || Date.now() - v.saidAt < 7000) return;
  const line = data.name === 'Bash' ? String(data.what || '').replace(/\s*\(≈[^)]*\)\s*$/, '')
    : data.name.startsWith('mcp__claude-in-chrome') ? 'Работаю в браузере' : NARRATE[data.name];
  if (!line || line === v.narrated) return;
  v.narrated = line;
  utter(line);
}
function utter(text) {
  const plain = text.replace(/!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'ссылка').replace(/[*_#`>🎤]+/g, '').trim();
  if (!voice || !/[\p{L}\p{N}]/u.test(plain)) return;
  const k = voice.asked++;
  voice.saidAt = Date.now();
  const early = voice.ahead.get(plain);
  if (early && !early.taken) {  // звук уже готов или в пути
    early.taken = true;
    if (early.ready) voice.ahead.delete(plain);
    voice.clips.set(k, early);
    pump(voice);
  } else {
    toMac({ type: 'speak', k, text: plain, fresh: !voice.clips.size });
    voice.clips.set(k, { parts: [], got: 0, text: plain });
  }
  paint();
}
function sound(m) {
  // Mac озвучивает фразу сам, не дожидаясь нашей просьбы
  if (m.ahead && voice && !voice.ahead.has(m.ahead)) voice.ahead.set(m.ahead, { parts: [], got: 0, text: m.ahead });
  const clip = m.ahead ? voice?.ahead.get(m.ahead) : voice?.clips.get(m.k);
  if (!clip || m.soon) return;
  if (m.of) {
    clip.parts[m.i] = m.data;
    if (++clip.got < m.of) return;
    clip.url = URL.createObjectURL(new Blob([fromB64(clip.parts.join(''))], { type: 'audio/mp4' }));
  }
  clip.ready = true;  // без звука — на Mac нет Piper, прочтёт устройство
  if (m.ahead && clip.taken) voice.ahead.delete(m.ahead);
  pump(voice);
}
function pump(v) {
  if (voice !== v || v.playing || v.held) return;
  const clip = v.clips.get(v.next);
  if (!clip?.ready) return;
  if (Date.now() < v.quiet) return void setTimeout(() => pump(v), v.quiet - Date.now());
  v.playing = clip;
  if (v.measure) { toMac({ type: 'timing', ms: Date.now() - v.measure }); v.measure = 0; }
  const over = () => {
    if (voice !== v || v.playing !== clip) return;
    v.playing = null;
    v.clips.delete(v.next++);
    if (clip.url) URL.revokeObjectURL(clip.url);
    if (!v.clips.size) { toMac({ type: 'spoke' }); if (v.dialog) v.dialog = Date.now() + 30000; }
    paint();
    pump(v);
  };
  if (clip.url) {
    v.player.onended = v.player.onerror = over;
    v.player.src = clip.url;
    v.player.play().catch(over);
  } else {
    const words = new SpeechSynthesisUtterance(clip.text);
    words.lang = 'ru-RU';
    words.onend = words.onerror = over;
    speechSynthesis.speak(words);
  }
  paint();
}
function resume(v) {
  v.player.volume = 1;
  if (!v.held) return;
  v.held = false;
  if (v.playing?.url) v.player.play().catch(() => {});
  else pump(v);
}
function hush() {
  const v = voice;
  if (!v) return;
  for (const clip of v.clips.values()) if (clip.url) URL.revokeObjectURL(clip.url);
  v.clips.clear();
  v.ahead.clear();
  v.next = v.asked;
  v.playing = null;
  v.held = false;
  v.buffer = '';
  v.code = false;
  v.player.pause();
  v.player.volume = 1;
  window.speechSynthesis?.cancel();
  toMac({ type: 'hush' });
  paint();
}

// что Mac услышал
function heard(m) {
  const v = voice;
  if (!v) return;
  v.sent = 0;
  if (m.dialog !== undefined) v.dialog = m.dialog ? Date.now() + m.dialog : 0;
  if (m.result === 'noise' || m.result === 'ignored') return resume(v);
  if (m.result === 'stranger') { v.stranger = Date.now(); resume(v); return paint(); }
  accept(v, m.phrase);
  if (m.result === 'sent') { talk.waiting.push(m.text); status(''); down(); }
  else if (m.result === 'hello') utter('Слушаю.');
  else if (m.result === 'stop') utter('Хорошо.');
  else if (m.result === 'off') {
    utter('Выключаю голос.');
    v.leaving = true;
    setTimeout(() => { if (voice === v) voiceOff(); }, 6000);
  }
  paint();
}

// круг и подпись: ждёт, слушает, думает или говорит
function paint() {
  const v = voice;
  if (!v) return;
  if (v.leaving && !v.clips.size) return voiceOff();
  if (v.held && !v.phrase && Date.now() - v.sent > 12000) resume(v);  // Mac промолчал: договариваем
  const working = talk.waiting.length || talk.chats.find((c) => c.id === talk.chat)?.working;
  const phase = !v.ready || !talk.ready ? 'waiting' : v.clips.size ? 'speaking' : working || v.sent && Date.now() - v.sent < 15000 ? 'thinking' : 'listening';
  const label = Date.now() - v.stranger < 4000 ? 'Это не твой голос'
    : { waiting: 'Соединяюсь…', speaking: 'Говорю', thinking: 'Думаю…', listening: Date.now() < v.dialog ? 'Слушаю' : 'Скажи «Финн…»' }[phase];
  $('voiceScreen').dataset.phase = phase;
  $('voiceScreen').dataset.hearing = v.phrase && v.phrase.silent < 0.6 ? '1' : '';
  if ($('voiceBig').textContent !== label) $('voiceBig').textContent = $('voiceState').textContent = label;
  native({ voice: true, phase, label, hearing: !!(v.phrase && v.phrase.silent < 0.6), stranger: Date.now() - v.stranger < 4000 });
}
function voiceOff() {
  const v = voice;
  if (!v) return;
  v.leaving = false;  // иначе paint() из hush() снова позовёт выключение
  hush();
  voice = null;
  clearInterval(v.timer);
  v.stream?.getTracks().forEach((t) => t.stop());
  v.ctx.close().catch(() => {});
  v.wake?.release().catch(() => {});
  toMac({ type: 'voice', on: false });
  native({ voice: false });
  $('voiceScreen').hidden = $('voiceBar').hidden = true;
  $('voiceBtn').textContent = '🎤 Голос';
}
async function voiceOn() {
  const Context = window.AudioContext || window.webkitAudioContext;
  const v = voice = { ctx: new Context(), player: new Audio(), pre: [], clips: new Map(), ahead: new Map(), buffer: '', floor: 0.002, recent: [], loud: 0, saidAt: 0, narrated: '', quiet: 0, deaf: 0, accepted: 0, done: 0, last: 0,
    phrases: Date.now() % 1e9, asked: 0, next: 0, dialog: 0, stranger: 0, sent: 0, at: 0, sum: 0, count: 0 };
  // iPhone разрешает звук только сразу после нажатия, поэтому до любых ожиданий
  v.ctx.resume();
  v.player.src = SILENCE;
  v.player.play().catch(() => {});
  if (navigator.audioSession) navigator.audioSession.type = 'play-and-record';
  $('voiceScreen').hidden = $('voiceBar').hidden = false;
  $('voiceBtn').textContent = 'Выключить голос';
  v.timer = setInterval(paint, 200);
  paint();
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } })
      .catch(() => { throw new Error('Микрофон не разрешён: проверь разрешения сайта.'); });
    if (voice !== v) return stream.getTracks().forEach((t) => t.stop());
    v.stream = stream;
    await v.ctx.audioWorklet.addModule(URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' })));
    const node = new AudioWorkletNode(v.ctx, 'ear');
    node.port.onmessage = (e) => hearPart(v, e.data);
    v.ctx.createMediaStreamSource(stream).connect(node);
    node.connect(v.ctx.destination);  // тишина: без выхода часть браузеров не крутит обработчик
    await connect();
    if (voice !== v) return;
    await toMac({ type: 'voice', on: true });
    v.wake = await navigator.wakeLock?.request('screen').catch(() => null);
  } catch (error) {
    if (voice === v) voiceOff();
    $('sendError').textContent = error.message;
  }
}
$('voiceBtn').hidden = !navigator.mediaDevices?.getUserMedia || !window.AudioWorkletNode;
$('voiceBtn').onclick = () => (voice ? voiceOff() : voiceOn());
$('voiceEnd').onclick = voiceOff;
$('voiceHide').onclick = () => { $('voiceScreen').hidden = true; };
$('voiceBar').onclick = () => { $('voiceScreen').hidden = false; };
$('voiceOrb').onclick = () => { if (voice?.clips.size) hush(); };  // перебить пальцем

// ---------- открыть проект всем или закрыть (хозяин) ----------
let working = false;

const ACTIONS = { open: 'Открыть всем', close: 'Закрыть', hide: 'Скрыть', show: 'Вернуть', delete: 'Удалить' };

function access(g) {
  const box = el('div', 'access');
  const add = (action) => {
    const button = el('button', action === 'delete' ? 'ghost-btn danger' : 'ghost-btn', ACTIONS[action]);
    button.type = 'button';
    button.disabled = working;
    button.onclick = () => toggle(g, action);
    box.append(button);
  };
  if (g.hidden) {
    box.append(el('p', 'hint', 'Скрыт: на главном экране его нет. Сам проект цел.'));
    add('show');
  } else {
    if (g.kind !== 'link') {
      box.append(el('p', 'hint', g.open ? 'Открыт всем: его видит и может скачать любой, без ключа.' : 'Закрыт: видишь только ты.'));
      add(g.open ? 'close' : 'open');
    }
    add('hide');
  }
  add('delete');
  return box;
}

async function toggle(g, action) {
  const pin = code('detailPin');
  const say = (text) => { if (chosen === g) $('detailMsg').textContent = text; };
  if (action === 'delete') {  // нажать случайно нельзя: нужно написать название
    const site = g.kind === 'link' ? ` Сайт ${g.url} перестанет работать.` : '';
    const typed = prompt(`Удалить «${g.name}» насовсем: с GitHub и из Wave Studio?${site} Копия останется на Mac.\n\nЧтобы подтвердить, напиши название:`);
    if (typed === null) return;
    if (typed.trim().toLowerCase() !== g.name.toLowerCase()) return say('Не удалено: название не совпало.');
  }
  if (!/^\d{4}$/.test(pin)) { refusedCode(); say('Введи код Финна из четырёх цифр.'); $('detailPin').focus(); return; }
  if (action === 'open' && !confirm(`Открыть «${g.name}» всем? Любой в интернете сможет его увидеть и скачать.`)) return;
  if (action === 'hide' && g.open && !confirm(`«${g.name}» открыт всем. Скрыть и закрыть?`)) return;
  working = true;
  showDetail(g);
  say('Отправляю на Mac…');
  try {
    commandKey = await aesKey(slot.remote.key, ['encrypt', 'decrypt']);
    const id = await sendCommand({ kind: 'wave', text: JSON.stringify({ action, ref: g.id }), title: `${ACTIONS[action]}: ${g.name}`, pin });
    for (let i = 0; i < 180; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      const row = (await rpc('finn_recent', { p_limit: 20 })).find((r) => r.id === id);
      if (row?.result) {
        const result = await decrypt(row.result);
        if (result.ok && action === 'delete') {
          await codeWorked(pin);
          working = false;
          games = games.filter((x) => x !== g);
          if (chosen === g) $('detailBody').replaceChildren(el('p', 'about', 'Удалено. Копия лежит на Mac в папке Finn/wave/trash.'));
          $('detailMsg').textContent = '';
          return render();
        }
        if (result.ok) {
          if (action !== 'show') g.open = action === 'open';
          if (action !== 'close') g.hidden = action === 'hide';
          await codeWorked(pin);
        }
        else if (/^Код неверный/.test(result.output)) refusedCode();
        working = false;
        if (chosen === g && !$('detail').hidden) await showDetail(g);
        return say(result.ok ? 'Готово. Сайт обновится через минуту-две.' : result.output);
      }
      say(row?.status === 'running' ? 'Mac выкладывает…' : 'Жду, пока Mac заберёт…');
    }
    say('Mac пока не ответил: команда останется в очереди.');
  } catch (error) { say('Нет связи с Supabase: ' + error.message); }
  finally { working = false; }
}

// ---------- документы: у проектов без страницы открывается их главный .md ----------
async function read(g) {
  const name = g.files[g.entry];
  const cache = await caches.open('ws-blobs');
  let response = await cache.match(blobUrl(name));
  if (!response) {
    response = await fetch(blobUrl(name));
    if (!response.ok) throw new Error(response.status);
    await cache.put(blobUrl(name), response.clone());
  }
  const data = new Uint8Array(await response.arrayBuffer());
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: utf8.encode(`${g.id}/${g.entry}`) },
    await aesKey(g.key), data.subarray(12));
  $('docName').textContent = `${g.name} · ${g.entry}`;
  $('docBody').replaceChildren(...markdown(new TextDecoder().decode(plain)));
  $('doc').hidden = false;
  $('docBody').scrollTop = 0;
}
$('docClose').onclick = () => { $('doc').hidden = true; };

// markdown собираем узлами, а не через innerHTML: разметка из файла ничего не выполнит
function inline(node, text) {
  const pattern = /`([^`]+)`|\*\*([^*]+)\*\*|!?\[([^\]]*)\]\(([^)\s]+)[^)]*\)|(https?:\/\/[^\s<>()]+)/g;
  let from = 0;
  for (const m of text.matchAll(pattern)) {
    node.append(text.slice(from, m.index));
    from = m.index + m[0].length;
    if (m[1]) node.append(el('code', '', m[1]));
    else if (m[2]) node.append(el('strong', '', m[2]));
    else {
      const url = m[4] || m[5];
      if (!/^https?:\/\//i.test(url)) { node.append(m[3] || ''); continue; }
      const link = el('a', '', m[3] || url);
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      node.append(link);
    }
  }
  node.append(text.slice(from));
  return node;
}

function markdown(source, join = ' ') {
  const out = [];
  let list = null, para = [], fence = null;
  const flush = () => {
    if (para.length) out.push(inline(el('p'), para.join(join)));
    para = [];
    list = null;
  };
  for (const raw of source.replace(/\r/g, '').split('\n')) {
    if (fence) {
      if (/^\s*```/.test(raw)) fence = null;
      else fence.textContent += raw + '\n';
      continue;
    }
    if (/^\s*```/.test(raw)) { flush(); fence = el('pre'); out.push(fence); continue; }
    const line = raw.replace(/<!--.*?-->|<\/?[a-zA-Z][^>]*>/g, '');
    let m;
    if (!line.trim()) flush();
    else if ((m = line.match(/^(#{1,6})\s+(.*)/))) { flush(); out.push(inline(el('h' + Math.min(m[1].length + 1, 6)), m[2])); }
    else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); out.push(el('hr')); }
    else if (/^\s*\|/.test(line)) {
      if (list?.tagName !== 'TABLE') { flush(); list = el('table'); out.push(list); }
      if (/^\s*\|[\s|:-]+$/.test(line)) continue;  // черта под заголовком
      const row = el('tr'), tag = list.childElementCount ? 'td' : 'th';
      for (const cell of line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/)) row.append(inline(el(tag), cell.trim().replace(/\\\|/g, '|')));
      list.append(row);
    } else if ((m = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.*)/))) {
      const tag = m[1] ? 'UL' : 'OL';
      if (list?.tagName !== tag) { flush(); list = el(tag.toLowerCase()); if (m[2] > 1) list.start = +m[2]; out.push(list); }
      list.append(inline(el('li'), m[3]));
    } else if ((m = line.match(/^\s*>\s?(.*)/))) { flush(); out.push(inline(el('blockquote'), m[1])); }
    else { list = null; para.push(line.trim()); }
  }
  flush();
  return out;
}

// ---------- браузер, который работает на Mac ----------
// Mac открывает страницу и присылает её снимок: разметку без скриптов. Прокрутка, масштаб и набор —
// здесь, на устройстве; обмен идёт только при новой странице и при действиях на ней.
let web = null;  // {session, n, channel, key, hello, ready, page, view, parts, dirty, busy}

const bytes = (value) => utf8.encode(JSON.stringify(value));
// что может прийти внутри снимка: сами данные, без ссылок куда-либо
const WEB_ASSET = /^data:(image|font)\/[\w.+-]+;base64,[A-Za-z0-9+/=]*$/;
const WEB_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

async function webSend(message) {
  if (!web) return;
  const to = web;
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const n = ++to.n;
  const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8.encode('in') }, to.key,
    bytes({ ...message, session: to.session, n, t: Date.now() }));
  const all = new Uint8Array(12 + sealed.byteLength);
  all.set(iv);
  all.set(new Uint8Array(sealed), 12);
  to.channel.send({ type: 'broadcast', event: 'in', payload: { d: toB64(all) } });
}

// действие, на которое ждём ответ: пока ждём, нажатия на странице не копятся
function webAsk(message, note = 'Жду Mac…') {
  if (!web?.ready) return;
  web.busy = true;
  web.said = '';
  $('webNote').textContent = note;
  webWait();
  const size = webSize();
  return webSend({ ...message, ...size });
}
function webWait() {
  clearTimeout(web.wait);
  web.wait = setTimeout(() => {
    if (!web) return;
    web.busy = false;
    $('webNote').textContent = 'Mac не отвечает. Если он проснулся, нажми «Открыть браузер».';
    $('webStart').hidden = false;
  }, 40000);
}
function webCalm(note = web?.said || '') {  // said — сообщение со страницы, его не затираем
  if (!web) return;
  clearTimeout(web.wait);
  web.busy = false;
  $('webNote').textContent = note;
}

async function webReceive(d) {
  const data = fromB64(d);
  let m;
  try {
    m = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: data.subarray(0, 12), additionalData: utf8.encode('out') }, web.key, data.subarray(12))));
  } catch { return; }
  if (!web || (m.session !== web.session && m.for !== web.session)) return;
  if (m.type === 'part') return webPart(m);
  if (m.type === 'ready') {
    clearTimeout(web.hello);
    web.ready = true;
    codeWorked(web.pin);
    $('webStart').hidden = true;
    $('webNote').textContent = web.view ? '' : 'Введи адрес или запрос.';
  } else if (m.type === 'loading') {
    webWait();
    webAddress(m.url);
    $('webNote').textContent = 'Mac открывает страницу…';
  } else if (m.type === 'refused') {
    clearTimeout(web.hello);
    webStop();
    if (/^Код неверный/.test(m.text)) { refusedCode(); $('webNote').textContent = 'Код этого браузера не совпал с кодом Финна: введи код Финна.'; }
    else $('webNote').textContent = m.text;
  } else if (m.type === 'same') webCalm();
  else if (m.type === 'note') $('webNote').textContent = web.said = String(m.text || '');
  else webCalm(m.text || '');
}

const webAddress = (url) => { if (document.activeElement !== $('webUrl')) $('webUrl').value = url === 'about:blank' ? '' : url; };

// снимок приходит частями; потерявшиеся просим ещё раз
function webPart(m) {
  if (m.page <= (web.shown || 0) || !(m.of > 0 && m.of <= 200) || !(m.i >= 0 && m.i < m.of)) return;
  if (web.parts?.page !== m.page) web.parts = { page: m.page, got: new Array(m.of), count: 0, tries: 0, gz: m.gz };
  const parts = web.parts;
  if (!parts.got[m.i]) { parts.got[m.i] = m.data; parts.count++; }
  clearTimeout(parts.timer);
  webWait();
  if (parts.count < m.of) {
    $('webNote').textContent = `Загружаю страницу: ${parts.count} из ${m.of}`;
    const again = () => {
      if (web?.parts !== parts || ++parts.tries > 3) return;
      webSend({ type: 'resend', page: parts.page, parts: [...parts.got.keys()].filter((i) => !parts.got[i]) });
      parts.timer = setTimeout(again, 8000);
    };
    parts.timer = setTimeout(again, 6000);
    return;
  }
  web.parts = null;
  web.shown = m.page;
  webUnpack(parts).then((page) => webRender(page, m.page)).catch(() => webCalm('Страница пришла повреждённой, нажми «Снимок».'));
}

async function webUnpack(parts) {
  let blob = new Blob(parts.got.map(fromB64));
  if (parts.gz) blob = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).blob();
  return JSON.parse(await blob.text());
}

// чужая страница: ещё раз вычищаем всё исполняемое и любые адреса (Mac это уже делал, но здесь решает устройство)
function webClean(root) {
  for (const el of [...root.querySelectorAll('*')]) {
    const name = el.localName.toLowerCase();
    if (/^(script|noscript|meta|base|link|iframe|frame|frameset|object|embed|portal|animate|set)$/.test(name)) { el.remove(); continue; }
    for (const { name: key, value } of [...el.attributes]) {
      const plain = key.toLowerCase();
      const link = /^(href|xlink:href|src|action|formaction|data|poster|background|srcset|srcdoc|ping)$/.test(plain);
      const safe = plain === 'src' || plain === 'href' || plain === 'xlink:href'
        ? /^(#|about:invalid$|data:,finn-\d+$)/.test(value) || WEB_ASSET.test(value) || (plain === 'src' && value === '')
        : false;
      if (plain.startsWith('on') || (link && !safe) || /^\s*(javascript|vbscript):/i.test(value)) el.removeAttribute(key);
    }
    if (name === 'template') webClean(el.content);
  }
}

function webDocument(page) {
  const doc = new DOMParser().parseFromString(String(page.html), 'text/html');
  webClean(doc);
  const policy = doc.createElement('meta');
  policy.httpEquiv = 'Content-Security-Policy';
  policy.content = WEB_CSP;
  doc.head.prepend(policy);
  const assets = Array.isArray(page.assets) ? page.assets : [];
  return (page.quirks ? '' : '<!DOCTYPE html>') + doc.documentElement.outerHTML
    .replace(/data:,finn-(\d+)/g, (_, i) => (WEB_ASSET.test(assets[i]) ? assets[i] : 'data:,'));
}

function webRender(page, number) {
  if (!web) return;
  const mine = web, screen = $('webScreen');
  const same = mine.page?.url === page.url;
  const size = (v, max) => Math.min(max, Math.max(100, Number(v) || 0));
  const view = document.createElement('div');
  view.className = 'webpage';
  const hit = document.createElement('div');
  hit.className = 'webhit';
  const show = (ready) => {
    if (web !== mine || mine.shown !== number) { view.remove(); return; }
    const top = screen.scrollTop;
    mine.view?.root.remove();
    mine.page = { url: page.url, number, width: size(page.width, 2400), height: size(page.height, 40000) };
    mine.view = ready;
    mine.dirty = new Map();
    view.style.visibility = '';
    webFit();
    screen.scrollLeft = 0;
    screen.scrollTop = same ? top : (Number(page.scroll) || 0) * ready.scale;
    $('webType').hidden = page.mode !== 'shot';
    webAddress(page.url);
    webCalm();
  };

  if (page.mode === 'shot') {  // canvas, видео: только картинка
    const img = document.createElement('img');
    img.alt = '';
    img.draggable = false;
    hit.classList.add('shot');
    view.append(img, hit);
    view.style.visibility = 'hidden';
    const ready = { root: view, content: img, hit, shot: true, scale: 1 };
    webShotTouch(hit, ready);
    img.onload = () => show(ready);
    img.src = WEB_ASSET.test(page.image) ? page.image : '';
    screen.append(view);
    return;
  }

  const frame = document.createElement('iframe');
  // без allow-scripts: ни одна строчка со страницы не выполнится; same-origin нужен, чтобы мы сами видели, куда нажали
  frame.setAttribute('sandbox', 'allow-same-origin');
  frame.setAttribute('scrolling', 'no');
  frame.tabIndex = -1;
  frame.title = String(page.title || 'Страница');
  frame.style.background = String(page.bg || '#fff');
  frame.style.width = size(page.width, 2400) + 'px';
  frame.style.height = size(page.height, 40000) + 'px';
  view.append(frame, hit);
  view.style.visibility = 'hidden';
  frame.onload = () => {
    const doc = frame.contentDocument;
    if (!doc?.querySelector('meta[http-equiv]')) return;  // пустой about:blank до снимка
    frame.onload = null;
    const ready = { root: view, content: frame, hit, frame, doc, scale: 1, fields: [] };
    // шрифты и картинки уже внутри, но раскладываются не мгновенно
    ready.prepare = () => webProxies(ready);  // пока панель скрыта, размеров ещё нет
    setTimeout(() => show(ready), 50);  // не requestAnimationFrame: в фоне он стоит
  };
  screen.append(view);
  frame.srcdoc = webDocument(page);
}

// подогнать ширину снимка под окно (поворот iPad): без обмена с Mac
function webFit() {
  const view = web?.view, screen = $('webScreen');
  if (!view || !screen.clientWidth) return;
  const { width, height } = web.page;
  view.scale = Math.min(view.shot ? 2 : 1.6, screen.clientWidth / width);
  if (Math.abs(view.scale - 1) < 0.02) view.scale = 1;
  view.prepare?.();
  view.prepare = null;
  view.root.style.width = width * view.scale + 'px';
  view.root.style.height = height * view.scale + 'px';
  for (const node of view.root.children) {
    if (node === view.hit) continue;
    node.style.transform = view.scale === 1 ? '' : `scale(${view.scale})`;
    if (node.classList.contains('webproxy') || node.classList.contains('webscroll')) node.style.transform = '';
  }
  if (view.shot) { view.content.style.width = width + 'px'; view.content.style.height = height + 'px'; }
  else view.place?.();
}
new ResizeObserver(() => webFit()).observe($('webScreen'));

// все элементы снимка, включая теневые деревья
function webAll(root, out = []) {
  for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) webAll(el.shadowRoot, out); }
  return out;
}
// что под точкой и ближайший к нему элемент с номером
function webUnder(doc, x, y) {
  let el = doc.elementFromPoint(x, y);
  while (el?.shadowRoot) {
    const deeper = el.shadowRoot.elementFromPoint(x, y);
    if (!deeper || deeper === el) break;
    el = deeper;
  }
  return el;
}
const webUp = (el) => el?.assignedSlot || el?.parentElement || el?.getRootNode().host || null;

const WEB_TEXT = 'textarea,select,[contenteditable=""],[contenteditable=true],input:not([type]),'
  + ['text', 'search', 'email', 'url', 'tel', 'password', 'number', 'date', 'time', 'datetime-local', 'month', 'week', 'range', 'color'].map((t) => `input[type=${t}]`).join(',');

// Поверх снимка лежит прозрачный слой: Safari не даёт слушать нажатия внутри фрейма без скриптов.
// Поля для набора и внутренние прокрутки получают настоящих «двойников» поверх этого слоя.
function webProxies(view) {
  const doc = view.doc;
  const all = webAll(doc);
  for (const el of all) if (el.hasAttribute('data-st')) el.scrollTop = Number(el.getAttribute('data-st'));
  const visibleAt = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) return false;
    let hit = webUnder(doc, r.left + r.width / 2, r.top + r.height / 2);
    while (hit && hit !== el && hit.localName !== 'label') hit = webUp(hit);
    return !!hit;
  };
  const boxes = [];
  const put = (node, el) => {
    boxes.push({ node, el });
    view.root.append(node);
  };
  view.place = () => {
    const k = view.scale;
    for (const { node, el } of boxes) {
      const r = el.getBoundingClientRect();
      Object.assign(node.style, { left: r.left * k + 'px', top: r.top * k + 'px', width: r.width * k + 'px', height: r.height * k + 'px' });
    }
  };

  let scrollers = 0;
  for (const el of all) {
    if (scrollers >= 40 || el === doc.documentElement || el === doc.body || el.localName === 'textarea' || el.localName === 'select') continue;
    const tall = el.scrollHeight > el.clientHeight + 8, wide = el.scrollWidth > el.clientWidth + 8;
    if (!(tall || wide) || el.clientHeight < 30 || el.clientWidth < 60) continue;
    const style = view.frame.contentWindow.getComputedStyle(el);
    const can = (v) => v === 'auto' || v === 'scroll';
    if (!(tall && can(style.overflowY)) && !(wide && can(style.overflowX))) continue;
    scrollers++;
    const node = document.createElement('div');
    node.className = 'webscroll';
    const inside = node.appendChild(document.createElement('div'));
    inside.style.cssText = `width:${el.scrollWidth}px;height:${el.scrollHeight}px`;
    put(node, el);
    node.onscroll = () => { el.scrollTop = node.scrollTop / view.scale; el.scrollLeft = node.scrollLeft / view.scale; view.place(); };
    queueMicrotask(() => { inside.style.cssText = `width:${el.scrollWidth * view.scale}px;height:${el.scrollHeight * view.scale}px`; node.scrollTop = el.scrollTop * view.scale; });
  }

  let fields = 0;
  for (const el of all) {
    if (fields >= 150 || !el.hasAttribute('data-f') || !el.matches(WEB_TEXT) || el.disabled || el.readOnly || !visibleAt(el)) continue;
    fields++;
    put(webField(view, el), el);
  }
}

// настоящее поле поверх нарисованного: клавиатура и списки iPad, набор без обмена
function webField(view, el) {
  const id = Number(el.dataset.f), rich = el.localName !== 'input' && el.localName !== 'textarea' && el.localName !== 'select';
  const node = document.createElement(el.localName === 'select' ? 'select' : el.localName === 'input' ? 'input' : 'textarea');
  node.className = 'webproxy';
  if (node.localName === 'input') node.type = el.type;
  if (node.localName === 'select') {
    node.multiple = el.multiple;
    for (const option of el.options) node.add(new Option(option.text, option.value, option.selected, option.selected));
  } else {
    for (const name of ['min', 'max', 'step', 'maxlength', 'inputmode', 'enterkeyhint', 'autocapitalize']) if (el.hasAttribute(name)) node.setAttribute(name, el.getAttribute(name));
    node.value = rich ? el.innerText : el.value;
    node.autocomplete = 'off';
  }
  node.setAttribute('aria-label', el.getAttribute('aria-label') || el.getAttribute('placeholder') || 'Поле на странице');
  const s = view.frame.contentWindow.getComputedStyle(el);
  const solid = (c) => c && c !== 'rgba(0, 0, 0, 0)';
  Object.assign(node.style, {
    fontFamily: s.fontFamily, fontSize: Math.max(16, parseFloat(s.fontSize) * view.scale || 16) + 'px', color: s.color, textAlign: s.textAlign,
    background: solid(s.backgroundColor) ? s.backgroundColor : '#fff', borderRadius: s.borderRadius,
    paddingLeft: s.paddingLeft, paddingRight: s.paddingRight,
  });
  if (!solid(s.backgroundColor) && /rgb\(2[2-5]\d, 2[2-5]\d, 2[2-5]\d/.test(s.color)) node.style.background = '#222';  // светлый текст на тёмном

  const keep = () => {
    if (rich) el.textContent = node.value;
    else if (node.localName === 'select') [...el.options].forEach((o, i) => o.toggleAttribute('selected', (o.selected = !!node.options[i]?.selected)));
    else el.value = node.value;
    web?.dirty.set(id, node.value);
  };
  if (node.localName === 'select') node.onchange = () => { keep(); webFlush({ check: true }); };
  else node.oninput = keep;
  // «потерял фокус» — отправляем; если это из-за нажатия на кнопку, набранное уедет вместе с ним
  node.onblur = () => setTimeout(() => { if (web?.view === view && !web.busy && document.activeElement?.className !== 'webproxy') webFlush(); }, 350);
  node.onkeydown = (e) => {
    const submits = node.localName === 'input' || (el.localName === 'textarea' && (el.getAttribute('rows') === '1' || el.getAttribute('role') === 'combobox')) || el.getAttribute('role') === 'combobox';
    if (e.key !== 'Enter' || e.isComposing || e.shiftKey || !submits) return;
    e.preventDefault();
    keep();
    webFlush({ enter: id });
    node.blur();
  };
  return node;
}

const webFields = () => {
  const fields = [...web.dirty].map(([id, value]) => ({ id, value }));
  web.dirty.clear();
  return fields;
};
function webFlush({ enter, check } = {}) {
  if (!web?.view || (!web.dirty.size && !enter)) return;
  const message = { type: 'fill', page: web.page.number, fields: webFields(), enter, check };
  if (enter || check) webAsk(message);
  else webSend(message);  // просто заполнить: ответ не нужен и страницу не перерисовывает
}

// нажатие на страницу
$('webScreen').addEventListener('click', (e) => {
  const view = web?.view;
  if (!view || !view.root.contains(e.target) || e.target.classList.contains('webproxy') || web.busy) return;
  const box = view.root.getBoundingClientRect();
  const x = (e.clientX - box.left) / view.scale, y = (e.clientY - box.top) / view.scale;
  if (view.shot) return webAsk({ type: 'tap', page: web.page.number, x, y });
  let el = webUnder(view.doc, x, y);
  while (el && !el.hasAttribute('data-f')) el = webUp(el);
  if (!el) return;  // нажали мимо всего: обмениваться нечем
  if (el.matches('input[type=file]')) { $('webNote').textContent = 'Файлы с этого устройства на страницу не отправить.'; return; }
  if (el.matches(WEB_TEXT)) return;
  // галочки видно сразу, не дожидаясь Mac
  const box2 = el.localName === 'label' ? el.control : el;
  if (box2?.type === 'checkbox') box2.checked = !box2.checked;
  else if (box2?.type === 'radio') box2.checked = true;
  const r = el.getClientRects()[0] || el.getBoundingClientRect();
  const part = (v, from, length) => (length ? (v - from) / length : 0.5);
  webAsk({ type: 'click', page: web.page.number, id: Number(el.dataset.f), fx: part(x, r.left, r.width), fy: part(y, r.top, r.height), fields: webFields() });
});

// страница-картинка: провёл пальцем или колёсиком — Mac прокрутит и пришлёт новый снимок
function webShotTouch(hit, view) {
  let from = null, wheel = null;
  const scroll = (x, y, dx, dy) => { if (web?.view === view && !web.busy) webAsk({ type: 'scroll', page: web.page.number, x, y, dx, dy }); };
  const at = (e) => { const box = hit.getBoundingClientRect(); return [(e.clientX - box.left) / view.scale, (e.clientY - box.top) / view.scale]; };
  hit.onpointerdown = (e) => { from = { x: e.clientX, y: e.clientY, at: at(e) }; };
  hit.onpointerup = (e) => {
    const dx = from ? from.x - e.clientX : 0, dy = from ? from.y - e.clientY : 0;
    if (from && Math.hypot(dx, dy) > 40) scroll(...from.at, dx / view.scale * 1.5, dy / view.scale * 1.5);
    from = null;
  };
  hit.onwheel = (e) => {
    e.preventDefault();
    if (!wheel) setTimeout(() => { scroll(...wheel.at, wheel.dx, wheel.dy); wheel = null; }, 400);
    wheel = { at: at(e), dx: (wheel?.dx || 0) + e.deltaX, dy: (wheel?.dy || 0) + e.deltaY };
  };
}

const webSize = () => {
  const box = $('webScreen').getBoundingClientRect();
  const fit = (v) => Math.round(Math.min(1400, Math.max(320, v)));
  return { width: fit(box.width), height: fit(box.height), mobile: box.width < 600, dpr: window.devicePixelRatio || 1 };
};

// канал открывается вместе с панелью: пока набирают код, Mac уже запускает Chrome
async function webConnect() {
  webStop();
  const raw = await crypto.subtle.importKey('raw', fromB64(slot.remote.key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mark = new Uint8Array(await crypto.subtle.sign('HMAC', raw, utf8.encode('browser-channel')));
  const name = 'finn-b-' + [...mark].map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 32);
  if (!sb) sb = window.supabase.createClient(slot.remote.url, slot.remote.anonKey);
  const mine = web = { session: toB64(crypto.getRandomValues(new Uint8Array(16))), n: 0, dirty: new Map(), key: await aesKey(slot.remote.key, ['encrypt', 'decrypt']), channel: sb.channel(name) };
  mine.joined = new Promise((resolve) => mine.channel.on('broadcast', { event: 'out' }, ({ payload }) => webReceive(payload.d))
    .subscribe((status) => { if (status === 'SUBSCRIBED') resolve(); }));
  await mine.joined;
}

// хозяин вошёл — Mac заранее запускает Chrome, чтобы «Браузер» открывался сразу
let warmed = false;
async function webWarm() {
  if (warmed || !slot?.remote || !window.supabase) return;
  warmed = true;
  await webConnect();
  await webSend({ type: 'warm' });
}

async function webOpen() {
  const pin = code('webPin');
  if (!/^\d{4}$/.test(pin)) { refusedCode(); $('webNote').textContent = 'Введи код Финна из четырёх цифр.'; return; }
  $('webNote').textContent = 'Связываюсь с Mac…';
  // заранее открытый канал мог заснуть вместе с вкладкой: тогда соединяемся заново
  if (!web || web.used || web.channel.state !== 'joined') await webConnect();
  if (!web) return;
  web.used = true;  // новый вход — новый сеанс
  web.pin = pin;
  clearTimeout(web.hello);
  web.hello = setTimeout(() => { webStop(); $('webNote').textContent = 'Mac не отвечает: он спит, выключен или служба не запущена.'; }, 20000);
  await webSend({ type: 'hello', pin, gz: !!window.DecompressionStream, ...webSize() });
}

function webStop() {
  if (!web) return;
  clearTimeout(web.hello);
  clearTimeout(web.wait);
  clearTimeout(web.parts?.timer);
  sb.removeChannel(web.channel);
  web = null;
  $('webStart').hidden = false;
  $('webType').hidden = true;
  $('webScreen').replaceChildren();
}

// открыли заново тот же сеанс — страница уже здесь, с Mac ничего не качаем
$('webBtn').onclick = () => {
  $('web').hidden = false;
  if (web?.ready) return;
  if (web?.used) webStop();
  webOpen().catch(() => { $('webNote').textContent = 'Нет связи с Supabase.'; });
};
$('webClose').onclick = () => { $('web').hidden = true; };
$('webStart').onsubmit = (e) => {
  e.preventDefault();
  webStop();  // кнопка видна, когда сеанса нет или Mac замолчал: начинаем заново
  webOpen();
};
$('webBar').onsubmit = (e) => { e.preventDefault(); webAsk({ type: 'go', url: $('webUrl').value }); $('webUrl').blur(); };
for (const type of ['back', 'forward', 'reload', 'snap']) $('web' + type).onclick = () => webAsk({ type });
$('webType').onsubmit = (e) => {
  e.preventDefault();
  if (web?.view?.shot) webAsk({ type: 'type', page: web.page.number, text: $('webKeys').value, enter: true });
  $('webKeys').value = '';
};

// ---------- одноразовая ссылка с Mac (tools/wave login): кладёт вход хозяина в кэш этого браузера ----------
async function oneTime() {
  const code = location.hash.match(/^#once=([0-9A-Z-]+)$/)?.[1];
  if (!code) return;
  history.replaceState(null, '', location.pathname);
  try {
    const keys = await fetchJson('keys.json');
    const kek = await deriveKek(code, keys.salt, keys.iterations);
    const found = await openSlot(kek, keys.slots);
    if (!found?.kek) { $('keyError').textContent = 'Ссылка устарела, сделай новую на Mac.'; return; }
    pending = found.kek;
  } catch { $('keyError').textContent = 'Нет связи, открой ссылку ещё раз.'; }
}

// ---------- запуск ----------
(async () => {
  if (!('serviceWorker' in navigator) || !window.isSecureContext) {
    document.body.textContent = 'Этому браузеру не хватает возможностей: открой по https в обычном окне.';
    return;
  }
  await navigator.serviceWorker.register('sw.js');
  await navigator.serviceWorker.ready;
  // игры отдаёт service worker, страница должна быть под ним (после принудительного обновления — нет)
  if (!navigator.serviceWorker.controller) {
    await new Promise((resolve) => { navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }); setTimeout(resolve, 3000); });
    if (!navigator.serviceWorker.controller) return location.reload();
  }
  await oneTime();
  await refresh();
})();
// ссылка открыта в уже открытой вкладке: страница сама не перезагрузится
window.onhashchange = () => { if (location.hash.startsWith('#once=')) location.reload(); };
