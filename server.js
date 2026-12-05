// Кино вдвоём: комнаты синхронизации видео. Без зависимостей, только Node.js.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

// Страницу читаем и сжимаем один раз при запуске: первый заход после «сна» Render и так долгий.
const PAGE_HEADERS = {
  'content-security-policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' blob: data:; media-src http: https: blob:; connect-src 'self'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer', // код комнаты из адреса не утекает на сайты с видео
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-cache',
};
const files = {};
for (const [url, file, type] of [['/', 'index.html', 'text/html; charset=utf-8'], ['/manifest.json', 'manifest.json', 'application/manifest+json']]) {
  const body = fs.readFileSync(path.join(__dirname, 'public', file));
  files[url] = { type, body, gz: zlib.gzipSync(body) };
}
const ROOM = /^[a-z0-9-]{1,32}$/;
// shortcut: комнаты живут в памяти и пропадают, когда все вышли или сервер перезапустился; нужна база, если состояние должно жить дольше.
const rooms = new Map(); // имя -> { clients: Set<res>, state, msgs: Map<id, сообщение>, lastMsg, mediaBytes, epoch, mode: 'private' | 'public', title }
const MAX_ROOMS = 500;
const MAX_CLIENTS = 50; // соединений в одной открытой комнате
const EMPTY_ROOM_TTL = 10 * 60 * 1000;

// Строка от пользователя для показа другим: без управляющих символов и не длиннее max.
const cleanText = (s, max) => String(s || '').replace(/\p{C}/gu, '').trim().slice(0, max);

// Комната для двоих (по ссылке-приглашению) или открытая (видна всем в списке). Вид задаёт тот, кто её создал.
function getRoom(name, mode, title) {
  let r = rooms.get(name);
  if (!r) {
    if (rooms.size >= MAX_ROOMS) return null;
    const open = mode === 'public';
    r = {
      clients: new Set(), state: null, msgs: new Map(), mediaBytes: 0,
      epoch: crypto.randomBytes(4).toString('hex'), // новая комната с тем же именем: телефон сбрасывает старый чат
      mode: open ? 'public' : 'private', title: open ? cleanText(title, 40) || 'Открытая комната' : '',
    };
    rooms.set(name, r);
  }
  clearTimeout(r.emptyTimer);
  return r;
}

// Опустевшая комната живёт ещё 10 минут: оба iPhone заблокировали экран — чат и фильм не пропадают.
function leaveRoom(name, r) {
  if (r.clients.size) return announceViewers(r);
  clearTimeout(r.emptyTimer);
  r.emptyTimer = setTimeout(() => { if (!r.clients.size) rooms.delete(name); }, EMPTY_ROOM_TTL).unref();
}

// Другим зрителям показываем pid, а не id: по секретному id можно действовать от чужого имени.
// 128 бит: подобрать id с таким же pid нельзя.
const pidOf = (id) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);

// Не больше ~3 действий в секунду с одного соединения (запас 30): спам не забивает комнату.
function allow(c) {
  const now = Date.now();
  c.tokens = Math.min(30, (c.tokens ?? 30) + ((now - (c.tokensAt || now)) / 1000) * 3);
  c.tokensAt = now;
  if (c.tokens < 1) return false;
  c.tokens -= 1;
  return true;
}

// Люди в комнате (без повторов: при переподключении у человека ненадолго два соединения).
const members = (r) => [...new Map([...r.clients].map((c) => [c.pid, { pid: c.pid, name: c.name }])).values()];

// Текущая позиция с учётом того, сколько видео проиграло с момента последнего события.
function snapshot(s) {
  const time = s.time + (s.playing ? (Date.now() - s.at) / 1000 : 0);
  return { type: 'state', playing: s.playing, time, url: s.url };
}

function send(res, msg) {
  if (res.writableLength > 256 * 1024) return res.destroy(); // телефон не читает поток: не копим ему память
  res.write(`data: ${JSON.stringify(msg)}\n\n`);
}

function announceViewers(r) {
  const list = members(r);
  for (const c of r.clients) send(c, { type: 'viewers', n: list.length, mode: r.mode, title: r.title, members: list, epoch: r.epoch });
}

function parseState(body, prev) {
  let s;
  try { s = JSON.parse(body); } catch { return null; }
  if (!s || typeof s.playing !== 'boolean' || !Number.isFinite(s.time) || s.time < 0) return null;
  let url = prev ? prev.url : '';
  if (s.url !== undefined) {
    if (typeof s.url !== 'string' || s.url.length > 2000 || !/^https?:\/\//i.test(s.url)) return null;
    url = s.url;
  }
  return { playing: s.playing, time: s.time, url, at: Date.now() };
}

// Поиск свободных фильмов Internet Archive идёт через наш сервер: телефону не нужен прямой доступ к archive.org.
const IA = 'https://archive.org';

async function getJson(url) {
  // Wikidata требует User-Agent с контактом: без него ~10 запросов в минуту, с ним 200
  const r = await fetch(url, { signal: AbortSignal.timeout(10000), headers: { 'user-agent': 'KinoVdvoem/1.0 (https://clode-project.onrender.com)' } });
  const host = new URL(url).host;
  if (!r.ok) throw new Error(`${host} ${r.status}`);
  if (Number(r.headers.get('content-length')) > 5e6) throw new Error(`${host}: слишком большой ответ`); // память сервера
  return r.json();
}
const iaJson = (path) => getJson(IA + path);

async function searchMovies(q) {
  const params = new URLSearchParams([
    ['q', `title:(${q}*) AND collection:feature_films AND mediatype:movies`], // * — по началу слова, для подсказок при вводе
    ['fl[]', 'identifier'], ['fl[]', 'title'], ['fl[]', 'year'],
    ['sort[]', 'downloads desc'], ['rows', '5'], ['output', 'json'],
  ]);
  const docs = (await iaJson(`/advancedsearch.php?${params}`)).response.docs;
  return docs.map((d) => ({ id: d.identifier, title: String(d.title), year: d.year ? String(d.year) : '' }));
}

// «Где посмотреть законно»: Wikidata знает, на каких сервисах есть фильм (Кинопоиск, Okko, ivi, Netflix…). Бесплатно, без ключа.
// Номера полей не зашиты: берём у фильма все внешние ID, чьё название — сервис, а адрес ссылки — из шаблона в самой Wikidata.
const WD = 'https://www.wikidata.org/w/api.php?format=json&';
const SERVICE = /^(netflix|okko|ivi|kinopoisk|apple tv|itunes|amazon prime video|prime video|disney\+|hbo max|hulu|wink|kion|premier|start|megogo|amediateka|more\.tv|google play movies)\b/i; // не «Google Play Store app»: это приложения, не фильмы
const RU_NAMES = { Kinopoisk: 'Кинопоиск', Ivi: 'ivi', Google: 'Google Play' };
const services = new Map(); // P-номер → { name, fmt } или null, если это не сервис; поля Wikidata не меняются, храним всё время работы
const wdEntities = async (ids, props) => (await getJson(WD + new URLSearchParams({
  action: 'wbgetentities', ids: ids.join('|'), props, languages: 'ru|en',
}))).entities || {};
const best = (claims = []) => (claims.find((c) => c.rank === 'preferred') || claims.find((c) => c.rank === 'normal'))?.mainsnak?.datavalue?.value;

// Одинаковые запросы (два человека ищут одно, подсказки при вводе) не тратят лимит Wikidata.
const whereCache = new Map(); // запрос → { at, job }
function whereToWatch(q) {
  const key = q.toLowerCase();
  const hit = whereCache.get(key);
  if (hit && Date.now() - hit.at < 12 * 3600e3) return hit.job;
  const job = findWhere(q);
  job.catch(() => whereCache.delete(key)); // ошибку не запоминаем: через минуту лимит снова есть
  whereCache.delete(key);
  whereCache.set(key, { at: Date.now(), job });
  if (whereCache.size > 500) whereCache.delete(whereCache.keys().next().value); // самый старый
  return job;
}

async function findWhere(q) {
  const found = (await getJson(WD + new URLSearchParams({
    action: 'wbsearchentities', search: q, language: 'ru', uselang: 'ru', type: 'item', limit: '7',
  }))).search || [];
  if (!found.length) return [];
  const items = await wdEntities(found.map((f) => f.id), 'labels|claims');
  const ids = (it) => Object.values(it?.claims || {}).flat().filter((c) => c.mainsnak?.datatype === 'external-id' && c.rank !== 'deprecated');
  const unknown = [...new Set(Object.values(items).flatMap(ids).map((c) => c.mainsnak.property))].filter((p) => !services.has(p));
  for (let i = 0; i < unknown.length; i += 50) { // больше 50 за раз API не отдаёт
    const props = await wdEntities(unknown.slice(i, i + 50), 'labels|claims');
    for (const p of unknown.slice(i, i + 50)) {
      const label = props[p]?.labels?.en?.value || '';
      const fmt = best(props[p]?.claims?.P1630); // P1630 — шаблон адреса, «$1» заменяется на ID
      services.set(p, SERVICE.test(label) && typeof fmt === 'string' && fmt.startsWith('https://')
        ? { name: RU_NAMES[label.split(' ')[0]] || label.replace(/\s+((film|movie|work|title|show|series)\s+)?ID$/i, ''), fmt } : null);
    }
  }
  return found.map((f) => {
    const links = new Map(); // у Apple TV бывает и movie, и show ID — одна ссылка на сервис
    for (const c of ids(items[f.id])) {
      const sv = services.get(c.mainsnak.property);
      const v = c.mainsnak.datavalue?.value;
      if (sv && typeof v === 'string' && !links.has(sv.name)) links.set(sv.name, sv.fmt.replace('$1', v.split('/').map(encodeURIComponent).join('/')));
    }
    const year = best(items[f.id]?.claims?.P577)?.time?.slice(1, 5); // P577 — дата выхода, «+1999-03-31T…»
    return {
      title: items[f.id]?.labels?.ru?.value || items[f.id]?.labels?.en?.value || f.label || '',
      desc: f.description || year || '',
      links: [...links].map(([name, url]) => ({ name, url })),
    };
  }).filter((m) => m.links.length).slice(0, 5);
}

const sizeLabel = (bytes) => {
  const n = Number(bytes) || 0;
  if (!n) return '';
  return n >= 1e9 ? `${(n / 1e9).toFixed(1).replace('.', ',')} ГБ` : `${Math.round(n / 1e6)} МБ`;
};

// Варианты качества фильма: по одному файлу на каждое разрешение, от лучшего к худшему.
async function movieOptions(id) {
  const files = (await iaJson(`/metadata/${encodeURIComponent(id)}`)).files || [];
  // h.264 играет везде; старый «512Kb MPEG4» Chrome на Android может не открыть; webm на iPhone только с iOS 17.4.
  const rank = (f) => (/h\.264/i.test(f.format) ? 0 : /512kb/i.test(f.format) ? 2 : 1) + (ext(f.name) === 'webm' ? 3 : 0);
  const byHeight = new Map();
  for (const f of files.filter((f) => isVideoPath(f.name))) {
    const h = Number(f.height) || 0;
    const cur = byHeight.get(h);
    // при равном формате берём самый большой файл: части фильма (VTS_01_1…) меньше целого
    if (!cur || rank(f) < rank(cur) || (rank(f) === rank(cur) && Number(f.size) > Number(cur.size))) byHeight.set(h, f);
  }
  const list = [...byHeight].sort((a, b) => b[0] - a[0]).map(([h, f]) => ({ h, r: rank(f), f }));
  // по умолчанию — надёжный формат и не выше 720p, чтобы не тратить лишний трафик
  const fit = (o) => (o.h <= 720 ? o.h : -o.h);
  const pick = list.reduce((best, o, i) => {
    const b = list[best];
    return o.r < b.r || (o.r === b.r && fit(o) > fit(b)) ? i : best;
  }, 0);
  return {
    pick,
    options: list.map(({ h, f }) => ({
      url: `/video?${new URLSearchParams({ id, file: f.name })}`,
      label: [h ? `${h}p` : f.format, sizeLabel(f.size)].filter(Boolean).join(' · '),
    })),
  };
}

const ID = /^\w[\w.-]{0,99}$/; // идентификатор archive.org; первый символ не точка, иначе «..» выходит из /download/

// Форматы, которые открывает iPhone (webm — с iOS 17.4). ogv, mkv, avi, mpg он не воспроизводит.
const PLAYABLE = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
const ext = (name) => (/\.(\w+)$/.exec(name) || [])[1]?.toLowerCase();

function isVideoPath(name) {
  // до 200 символов: закодированная ссылка (кириллица ×6) должна уложиться в лимит 2000 у parseState
  return typeof name === 'string' && name.length <= 200 && Object.hasOwn(PLAYABLE, ext(name))
    && !name.split('/').some((s) => s === '' || s === '.' || s === '..');
}

// Видео идёт через наш сервер: у части зрителей archive.org не открывается напрямую.
// shortcut: весь трафик фильмов проходит через сервер и тратит лимит трафика хостинга; при частом просмотре нужен свой CDN или прямые ссылки.
const MAX_STREAMS = 20; // несколько пар зрителей; браузер держит 1–2 потока на видео
let streams = 0;

function proxyVideo(req, res, id, file) {
  if (streams >= MAX_STREAMS) return res.writeHead(503).end();
  streams++;
  const ctrl = new AbortController();
  res.on('close', () => {
    streams--;
    ctrl.abort(); // зритель ушёл или перемотал: дальше не качаем
  });
  // Ждём ответа archive.org не дольше 15 с; на сам фильм таймаута нет, он идёт часами.
  const waiting = setTimeout(() => ctrl.abort(), 15000);
  const range = req.headers.range;
  // identity: иначе fetch распакует gzip, а content-length останется от сжатого ответа
  const headers = { 'accept-encoding': 'identity', ...(range && /^bytes=\d*-\d*$/.test(range) && { range }) };
  const url = `${IA}/download/${[id, ...file.split('/')].map(encodeURIComponent).join('/')}`;
  const fail = (why) => {
    console.error('video proxy:', id, JSON.stringify(file), why);
    if (res.headersSent) res.destroy();
    else res.writeHead(502).end();
  };
  fetch(url, { headers, signal: ctrl.signal })
    .then((r) => {
      clearTimeout(waiting);
      if (![200, 206, 416].includes(r.status)) { // 416 (перемотка за конец) отдаём как есть, плеер с ним справляется
        r.body?.cancel();
        return fail(`archive.org ${r.status}`);
      }
      const out = { 'content-type': PLAYABLE[ext(file)], 'accept-ranges': 'bytes' };
      for (const h of ['content-length', 'content-range']) if (r.headers.has(h)) out[h] = r.headers.get(h);
      res.writeHead(r.status, out);
      Readable.fromWeb(r.body).on('error', (e) => {
        if (!res.destroyed) console.error('video proxy stream:', id, JSON.stringify(file), e.message);
        res.destroy();
      }).pipe(res);
    })
    .catch((e) => {
      clearTimeout(waiting);
      if (!res.destroyed) fail(e.message); // зритель сам закрыл соединение: это не ошибка
    });
}

function replyJson(res, job) {
  job.then(
    (data) => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data)),
    (e) => {
      console.error('поиск:', e.message);
      res.writeHead(502).end();
    },
  );
}

// Чат. Сервер помнит последние сообщения комнаты: для истории вошедшему позже и чтобы менять/удалять мог только автор.
const MAX_MSGS = 200;
const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥'];
const parseJson = (body) => { try { return JSON.parse(body) || {}; } catch { return {}; } };
// Без управляющих символов и «переворачивающих» текст (RLO и т. п.); склейку смайликов (ZWJ) не трогаем.
const chatText = (t) => {
  const s = typeof t === 'string' ? t.replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, '').trim() : '';
  return s.length <= 500 ? s : '';
};

// Сообщение так, как его видит зритель c: «моё», прочитано ли, какие реакции его.
function chatEvent(m, c) {
  const mine = m.pid === c.pid;
  const ev = { type: 'chat', id: m.id, text: m.text, mine, from: m.pid, name: m.name, at: m.at };
  if (m.reply) ev.reply = m.reply;
  if (m.media && !m.deleted) ev.media = { kind: m.media.kind, ...(m.media.dur !== undefined && { dur: m.media.dur }), ...(m.media.gone && { gone: true }) };
  if (m.edited) ev.edited = true;
  if (m.deleted) ev.deleted = true;
  if (mine && m.seen) ev.seen = true;
  const reacts = reactsFor(m, c);
  if (reacts.length) ev.reacts = reacts;
  return ev;
}
const reactsFor = (m, c) => [...m.reacts].map(([emoji, who]) => ({ emoji, n: who.size, mine: who.has(c.pid) }));

const mediaLabel = (m) => (m.media.kind === 'photo' ? '📷 Фото' : '🎤 Голосовое');

// Новое сообщение (текст или файл); reply — номер сообщения, на которое отвечают.
function addMsg(r, from, fields, reply) {
  const q = reply !== undefined && r.msgs.get(reply);
  if (reply !== undefined && !q) return false;
  r.lastMsg = (r.lastMsg || 0) + 1;
  const msg = { id: r.lastMsg, pid: from.pid, name: from.name, at: Date.now(), reacts: new Map(), ...fields };
  if (q) msg.reply = { id: q.id, name: q.name, text: q.deleted ? '' : q.media ? mediaLabel(q) : q.text.slice(0, 100) }; // цитата на момент ответа
  r.msgs.set(msg.id, msg);
  if (r.msgs.size > MAX_MSGS) {
    const oldest = r.msgs.values().next().value;
    dropMedia(r, oldest);
    r.msgs.delete(oldest.id);
  }
  // В комнате держим не больше ROOM_MEDIA байт файлов: у самых старых файл пропадает, сообщение остаётся.
  for (const old of r.msgs.values()) {
    if (r.mediaBytes <= ROOM_MEDIA) break;
    if (old !== msg) dropMedia(r, old);
  }
  for (const c of r.clients) send(c, chatEvent(msg, c));
  return true;
}

// Голосовые и фото живут в памяти сервера, поэтому их объём ограничен.
// shortcut: файлы пропадают вместе с комнатой и при перезапуске; хранить в S3/R2, если нужна долгая история.
const MAX_FILE = 2 * 1024 * 1024;
const ROOM_MEDIA = 20 * 1024 * 1024;
const ALL_MEDIA = 150 * 1024 * 1024; // бесплатный Render даёт 512 МБ памяти на всё
const MEDIA_TYPES = { photo: ['image/jpeg'], voice: ['audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg', 'audio/mpeg'] };
let uploading = 0; // байты загрузок, которые ещё идут: тоже занимают память
const totalMedia = () => uploading + [...rooms.values()].reduce((sum, r) => sum + r.mediaBytes, 0);
function dropMedia(r, m) {
  if (!m.media?.buf) return;
  r.mediaBytes -= m.media.buf.length;
  m.media.buf = null;
  m.media.gone = true;
}

// Действия с сообщениями: что прислал зритель from. Возвращает false, если запрос неверный.
function chatAction(r, from, action, body) {
  const x = parseJson(body);
  const m = r.msgs.get(x.msg);
  if (action === '/chat') {
    const text = chatText(x.text);
    return Boolean(text) && addMsg(r, from, { text }, x.reply);
  }
  if (action === '/seen' && m) {
    for (const old of r.msgs.values()) if (old.id <= m.id && old.pid !== from.pid) old.seen = true;
    for (const c of r.clients) if (c.pid !== from.pid) send(c, { type: 'seen', upTo: m.id });
    return true;
  }
  if (!m || m.deleted) return false;
  if (action === '/react') {
    if (!REACTIONS.includes(x.emoji) || typeof x.on !== 'boolean') return false;
    const who = m.reacts.get(x.emoji) || new Set();
    x.on ? who.add(from.pid) : who.delete(from.pid);
    who.size ? m.reacts.set(x.emoji, who) : m.reacts.delete(x.emoji);
    for (const c of r.clients) send(c, { type: 'react', msg: m.id, reacts: reactsFor(m, c) });
    return true;
  }
  if (m.pid !== from.pid) return false; // менять и удалять можно только своё
  if (action === '/edit') {
    const text = chatText(x.text);
    if (!text || m.media) return false;
    m.text = text;
    m.edited = true;
    for (const o of r.msgs.values()) if (o.reply?.id === m.id) o.reply.text = text.slice(0, 100);
    for (const c of r.clients) send(c, { type: 'edit', msg: m.id, text });
    return true;
  }
  m.deleted = true; // /delete
  m.text = '';
  dropMedia(r, m);
  m.reacts.clear();
  for (const o of r.msgs.values()) if (o.reply?.id === m.id) o.reply.text = ''; // удалённое не остаётся в цитатах
  for (const c of r.clients) send(c, { type: 'delete', msg: m.id });
  return true;
}

const CHAT_ACTIONS = ['/chat', '/react', '/seen', '/edit', '/delete'];

const ROOM_ROUTES = new Set(['/events', '/media', '/upload', '/state', '/typing', ...CHAT_ACTIONS]);

// Тело небольшого POST-запроса; больше 4 КБ — 413.
function readBody(req, res, done) {
  let body = '';
  req.setEncoding('utf8'); // иначе буква, разрезанная между кусками, портится
  req.on('data', (c) => {
    body += c;
    if (body.length > 4096) tooBig(req, res);
  });
  req.on('end', () => { if (!res.headersSent) done(body); });
}

// 413 и закрыть соединение после ответа (если оборвать сразу, телефон не увидит причину).
function tooBig(req, res) {
  if (res.headersSent) return;
  req.removeAllListeners('data');
  res.writeHead(413, { connection: 'close' }).end();
  res.on('finish', () => req.destroy());
}

function handle(req, res) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { return res.writeHead(400).end(); }

  if (req.method === 'GET' && files[u.pathname]) {
    const f = files[u.pathname];
    const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    return res.writeHead(200, {
      ...PAGE_HEADERS,
      'content-type': f.type,
      vary: 'accept-encoding',
      ...(gzip && { 'content-encoding': 'gzip' }),
    }).end(gzip ? f.gz : f.body);
  }

  if (req.method === 'GET' && u.pathname === '/search') {
    const q = (u.searchParams.get('q') || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim(); // спецсимволы ломают язык запросов archive.org
    if (!q || q.length > 100) return res.writeHead(400).end();
    return replyJson(res, searchMovies(q));
  }
  if (req.method === 'GET' && u.pathname === '/where') {
    const q = (u.searchParams.get('q') || '').trim();
    if (!q || q.length > 100) return res.writeHead(400).end();
    return replyJson(res, whereToWatch(q));
  }
  if (req.method === 'GET' && u.pathname === '/movie') {
    const id = u.searchParams.get('id') || '';
    if (!ID.test(id)) return res.writeHead(400).end();
    return replyJson(res, movieOptions(id));
  }
  if (req.method === 'GET' && u.pathname === '/video') {
    const id = u.searchParams.get('id') || '';
    const file = u.searchParams.get('file') || '';
    if (!ID.test(id) || !isVideoPath(file)) return res.writeHead(400).end();
    return proxyVideo(req, res, id, file);
  }

  if (req.method === 'GET' && u.pathname === '/rooms') {
    const list = [...rooms].filter(([, r]) => r.mode === 'public' && r.clients.size).slice(0, 50)
      .map(([room, r]) => ({ room, title: r.title, n: members(r).length }));
    return replyJson(res, Promise.resolve(list));
  }

  if (!ROOM_ROUTES.has(u.pathname)) return res.writeHead(404).end();
  const name = u.searchParams.get('room') || '';
  const id = u.searchParams.get('id') || '';
  if (!ROOM.test(name) || !id || id.length > 64) return res.writeHead(400).end();
  const r = rooms.get(name);
  const from = r && [...r.clients].find((c) => c.id === id); // действовать в комнате может только тот, кто в ней

  if (req.method === 'GET' && u.pathname === '/events') {
    const room = getRoom(name, u.searchParams.get('mode'), u.searchParams.get('title'));
    if (!room) return res.writeHead(503).end(); // слишком много комнат
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    });
    const others = new Set([...room.clients].filter((c) => c.id !== id).map((c) => c.id));
    // shortcut: комнату для двоих защищает только длинный случайный код в ссылке; пароль или вход по аккаунту — если ссылки начнут утекать.
    if ((room.mode === 'private' && others.size >= 2) || room.clients.size >= MAX_CLIENTS) {
      send(res, { type: 'full' });
      if (!room.clients.size) leaveRoom(name, room); // комнату могли создать только что — пустую не держим вечно
      return res.end();
    }
    res.id = id;
    res.pid = pidOf(id);
    res.name = cleanText(u.searchParams.get('name'), 24) || 'Гость';
    room.clients.add(res);
    if (room.state) send(res, snapshot(room.state));
    announceViewers(room);
    for (const m of room.msgs.values()) send(res, chatEvent(m, res)); // история чата для вошедшего
    const ping = setInterval(() => res.write(': ping\n\n'), 25000); // хостинги рвут молчащие соединения
    req.on('close', () => {
      clearInterval(ping);
      room.clients.delete(res);
      leaveRoom(name, room);
    });
    return;
  }

  if (req.method === 'GET' && u.pathname === '/media') {
    const m = from && r.msgs.get(Number(u.searchParams.get('msg')));
    if (!m?.media?.buf) return res.writeHead(404).end(); // файлы комнаты видят только те, кто в ней
    return res.writeHead(200, {
      'content-type': m.media.type,
      'content-length': m.media.buf.length,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
    }).end(m.media.buf);
  }

  if (req.method !== 'POST') return res.writeHead(404).end();
  if (!from) return res.writeHead(400).end();
  if (!allow(from)) return res.writeHead(429).end();

  if (u.pathname === '/upload') {
    const kind = u.searchParams.get('kind');
    const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!Object.hasOwn(MEDIA_TYPES, kind) || !MEDIA_TYPES[kind].includes(type)) return res.writeHead(415).end();
    const declared = Number(req.headers['content-length']) || 0;
    if (declared > MAX_FILE) return tooBig(req, res);
    if (totalMedia() + Math.max(declared, 1) > ALL_MEDIA) return res.writeHead(507).end();
    const chunks = [];
    let size = 0;
    const settle = () => { uploading -= size; size = 0; };
    req.on('data', (c) => {
      if (size + c.length > MAX_FILE) {
        settle();
        return tooBig(req, res);
      }
      size += c.length;
      uploading += c.length;
      chunks.push(c);
    });
    req.on('close', settle);
    req.on('end', () => {
      if (res.headersSent) return;
      const buf = Buffer.concat(chunks);
      settle();
      if (!buf.length || !r.clients.has(from)) return res.writeHead(400).end();
      if (kind === 'photo' && !(buf[0] === 0xff && buf[1] === 0xd8)) return res.writeHead(400).end(); // не JPEG
      if (totalMedia() + buf.length > ALL_MEDIA) return res.writeHead(507).end();
      const media = { kind, type, buf };
      if (kind === 'voice') media.dur = Math.round(Math.min(Math.max(Number(u.searchParams.get('dur')) || 0, 0), 600));
      const replyTo = u.searchParams.get('reply');
      r.mediaBytes += buf.length;
      if (addMsg(r, from, { text: '', media }, replyTo === null ? undefined : Number(replyTo))) return res.writeHead(204).end();
      r.mediaBytes -= buf.length;
      res.writeHead(400).end();
    });
    return;
  }

  readBody(req, res, (body) => {
    if (u.pathname === '/typing') {
      // от спама «печатает» защищает общий лимит allow(): не больше ~3 действий в секунду
      for (const c of r.clients) if (c.id !== id) send(c, { type: 'typing', from: from.pid, name: from.name });
      return res.writeHead(204).end();
    }
    if (CHAT_ACTIONS.includes(u.pathname)) {
      return res.writeHead(chatAction(r, from, u.pathname, body) ? 204 : 400).end();
    }
    const s = parseState(body, r.state); // /state
    if (!s) return res.writeHead(400).end();
    r.state = s;
    const msg = snapshot(s);
    for (const c of r.clients) if (c.id !== id) send(c, msg); // отправителю эхо не шлём
    res.writeHead(204).end();
  });
}

const server = http.createServer((req, res) => {
  try {
    handle(req, res);
  } catch (e) { // одна ошибка в запросе не должна ронять все комнаты
    console.error('request failed:', req.method, JSON.stringify(req.url), e);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
});

if (require.main === module) {
  // Ошибка внутри обработчика событий (не в самом запросе) тоже не должна ронять всех: пишем в лог и работаем дальше.
  process.on('uncaughtException', (e) => console.error('uncaught:', e));
  process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`Кино вдвоём: http://localhost:${port}`));
}

module.exports = server;
