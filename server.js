// HiKi: комнаты синхронизации видео. Без зависимостей, только Node.js.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const accounts = require('./accounts');
const reviews = require('./reviews');
const social = require('./social');

// Страницу читаем и сжимаем один раз при запуске: первый заход после «сна» Render и так долгий.
// Встроенный скрипт страницы разрешаем по его хэшу, а не любой inline: внедрённый в страницу чужой <script> не запустится.
const scriptHash = (file) => crypto.createHash('sha256').update(/<script>([\s\S]*?)<\/script>/.exec(fs.readFileSync(path.join(__dirname, 'public', file), 'utf8'))[1]).digest('base64');
const PAGE_HEADERS = {
  'content-security-policy': `default-src 'self'; script-src 'self' 'sha256-${scriptHash('index.html')}'; style-src 'unsafe-inline'; img-src 'self' blob: data: https://i.ytimg.com; media-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
  'referrer-policy': 'no-referrer', // код комнаты из адреса не утекает на сайты с видео
  'x-content-type-options': 'nosniff',
  'strict-transport-security': 'max-age=31536000', // браузер больше не откроет сайт по незащищённому http
  'cache-control': 'no-cache',
};
// Плеер YouTube: его скрипт разрешён только на этой странице, в отдельном окошке внутри комнаты. Сам сайт чужих скриптов не пускает.
const YT_HEADERS = {
  'content-security-policy': `default-src 'none'; script-src 'sha256-${scriptHash('yt.html')}' https://www.youtube.com; frame-src https://www.youtube.com; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'`,
  'referrer-policy': 'strict-origin-when-cross-origin', // YouTube показывает видео, только если знает адрес сайта (без кода комнаты)
};
const files = {};
for (const [url, file, type] of [
  ['/', 'index.html', 'text/html; charset=utf-8'],
  ['/yt', 'yt.html', 'text/html; charset=utf-8'],
  ['/manifest.json', 'manifest.json', 'application/manifest+json'],
  ['/robots.txt', 'robots.txt', 'text/plain; charset=utf-8'],
  ['/.well-known/assetlinks.json', 'assetlinks.json', 'application/json'], // Android сверяет ключ приложения и убирает адресную строку
  ['/sw.js', 'sw.js', 'text/javascript; charset=utf-8'],
  ['/lottie.min.js', 'lottie.min.js', 'text/javascript; charset=utf-8'], // плеер анимированных эмодзи, грузится только когда нужен
  ['/icon.svg', 'icon.svg', 'image/svg+xml'],
  ['/icon-192.png', 'icon-192.png', 'image/png'],
  ['/icon-512.png', 'icon-512.png', 'image/png'],
  ['/icon-maskable.png', 'icon-maskable.png', 'image/png'],
  ['/apple-touch-icon.png', 'apple-touch-icon.png', 'image/png'],
  ['/og.jpg', 'og.jpg', 'image/jpeg'], // картинка превью ссылки в Telegram и WhatsApp
]) {
  const body = fs.readFileSync(path.join(__dirname, 'public', file));
  const text = !/^image\/(png|jpeg)/.test(type); // png и jpeg уже сжаты
  files[url] = { type, body, gz: text && zlib.gzipSync(body), cache: text ? 'no-cache' : 'public, max-age=604800' };
}
const NOT_FOUND = fs.readFileSync(path.join(__dirname, 'public', '404.html'));
const ROOM = /^[a-z0-9-]{1,32}$/;
// shortcut: комнаты живут в памяти и пропадают, когда все вышли или сервер перезапустился; нужна база, если состояние должно жить дольше.
const rooms = new Map(); // имя -> { clients: Set<res>, state, msgs: Map<id, сообщение>, lastMsg, mediaBytes, epoch, mode: 'private' | 'public', title, owner, banned, muted }
social.link(rooms);
const MAX_ROOMS = 500;
const MAX_CLIENTS = 50; // соединений в одной комнате: защита памяти сервера
const EMPTY_ROOM_TTL = 10 * 60 * 1000;

// Строка от пользователя для показа другим: без управляющих символов и не длиннее max.
const cleanText = (s, max) => String(s || '').replace(/\p{C}/gu, '').trim().slice(0, max);

// Комната по ссылке-приглашению (сколько угодно друзей, в списке не видна) или открытая (видна всем). Вид задаёт тот, кто её создал.
function getRoom(name, mode, title) {
  let r = rooms.get(name);
  if (!r) {
    if (rooms.size >= MAX_ROOMS) { // место занимают только комнаты, где кто-то есть: самую старую пустую освобождаем
      const empty = [...rooms].find(([, x]) => !x.clients.size);
      if (!empty) return null;
      clearTimeout(empty[1].emptyTimer);
      rooms.delete(empty[0]);
    }
    const open = mode === 'public';
    r = {
      clients: new Set(), state: null, msgs: new Map(), mediaBytes: 0,
      epoch: crypto.randomBytes(4).toString('hex'), // новая комната с тем же именем: телефон сбрасывает старый чат
      mode: open ? 'public' : 'private', title: cleanText(title, 40) || (open ? 'Открытая комната' : ''), // у комнаты по приглашению — например, «Обсуждение: Носферату»
      banned: new Set(), muted: new Set(), // открытая комната: pid выгнанных; «pid жалобщика + pid того, на кого жаловались»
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
const members = (r) => [...new Map([...r.clients].map((c) => [c.pid, { pid: c.pid, name: c.name, ...(c.ava && { ava: c.ava }) }])).values()];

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
  for (const c of r.clients) send(c, { type: 'viewers', n: list.length, mode: r.mode, title: r.title, members: list, epoch: r.epoch, ...(r.owner && { owner: r.owner, me: c.pid }) });
}

// Фильм в комнате — только с нашего сайта: хозяин чужого адреса узнал бы IP всех зрителей и показал бы им что угодно.
const videoPath = (id, file) => `/video?${new URLSearchParams({ id, file })}`;
const YT_ID = /^[\w-]{11}$/;
function filmPath(raw) {
  let u;
  try { u = new URL(raw, 'http://localhost'); } catch { return null; }
  if (u.pathname === '/yt') return YT_ID.test(u.searchParams.get('v')) ? `/yt?v=${u.searchParams.get('v')}` : null;
  const id = u.searchParams.get('id') || '', file = u.searchParams.get('file');
  return u.pathname === '/video' && ID.test(id) && isVideoPath(file) ? videoPath(id, file) : null;
}

function parseState(body, prev) {
  let s;
  try { s = JSON.parse(body); } catch { return null; }
  if (!s || typeof s.playing !== 'boolean' || !Number.isFinite(s.time) || s.time < 0) return null;
  const url = s.url === undefined ? prev?.url || '' : filmPath(s.url);
  if (url === null) return null;
  return { playing: s.playing, time: s.time, url, at: Date.now() };
}

// Поиск свободных фильмов Internet Archive идёт через наш сервер: телефону не нужен прямой доступ к archive.org.
const IA = 'https://archive.org';

// Чужой ответ читаем не длиннее max байт (иначе null): archive.org размер заранее обычно не присылает, а память у нас одна на всех.
async function bodyOf(r, max) {
  const parts = [];
  let size = 0;
  for await (const c of r.body ?? []) { // выход из цикла сам обрывает загрузку
    size += c.length;
    if (size > max) return null;
    parts.push(c);
  }
  return Buffer.concat(parts);
}

async function iaJson(path) {
  const r = await fetch(IA + path, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`archive.org ${r.status}`);
  const body = await bodyOf(r, 5e6);
  if (!body) throw new Error('archive.org: слишком большой ответ');
  return JSON.parse(body.toString('utf8'));
}

async function searchMovies(q, n = 5) {
  const params = new URLSearchParams([
    ['q', `title:(${q}*) AND collection:feature_films AND mediatype:movies`], // * — по началу слова, для подсказок при вводе
    ['fl[]', 'identifier'], ['fl[]', 'title'], ['fl[]', 'year'],
    ['sort[]', 'downloads desc'], ['rows', String(n)], ['output', 'json'],
  ]);
  const docs = (await iaJson(`/advancedsearch.php?${params}`)).response.docs;
  return docs.map((d) => ({ id: d.identifier, title: String(d.title), year: d.year ? String(d.year) : '' }));
}

// Каталог главной: ряды фильмов по жанрам. Запросы зашиты в код (ввод пользователя в них не попадает),
// ответ помним час, чтобы главная не ходила на archive.org при каждом открытии.
// без взрослого: фильмы в ленте видят все
const FEATURE = 'collection:feature_films AND mediatype:movies AND NOT subject:(erotica OR sexploitation OR adult OR nudity) AND NOT title:(sex OR nude OR porn OR erotic)';
const SHELVES = [
  ['Популярное', ''],
  ['Классика кино', 'year:[1900 TO 1949]'],
  ['Комедии', 'subject:comedy'],
  ['Ужасы', 'subject:horror'],
  ['Фантастика', 'subject:("science fiction" OR "sci-fi")'],
  ['Вестерны', 'subject:western'],
  ['Нуар и детективы', 'subject:("film noir" OR mystery OR crime)'],
  ['Мультфильмы', 'subject:(animation OR cartoon)'],
];
async function shelf([title, filter]) {
  const params = new URLSearchParams([
    ['q', `${FEATURE}${filter ? ` AND ${filter}` : ''}`],
    ['fl[]', 'identifier'], ['fl[]', 'title'], ['fl[]', 'year'],
    ['sort[]', 'downloads desc'], ['rows', '20'], ['output', 'json'],
  ]);
  const docs = (await iaJson(`/advancedsearch.php?${params}`)).response.docs;
  return { title, films: docs.map((d) => ({ id: d.identifier, title: String(d.title).slice(0, 120), year: d.year ? String(d.year).slice(0, 4) : '' })) };
}
let browseCache = null; // { at, job }
function browse() {
  if (!browseCache || Date.now() - browseCache.at > 3600e3) {
    const job = Promise.allSettled(SHELVES.map(shelf)).then((all) => {
      // shortcut: жанр, не ответивший сейчас, пропадает из ленты на час; нужен повтор отдельно, если станет заметно
      const rows = all.filter((x) => x.status === 'fulfilled' && x.value.films.length).map((x) => x.value);
      if (!rows.length) throw new Error('archive.org: каталог пуст');
      return rows;
    });
    job.catch(() => { if (browseCache?.job === job) browseCache = null; }); // сбой не запоминаем
    browseCache = { at: Date.now(), job };
  }
  return browseCache.job;
}

// Описание фильма для карточки: год, длительность, жанры и текст без разметки.
const abouts = new Map(); // id → Promise<object>
// [^<>], а не [^>]: на описании из одних «<» старый вариант занимал сервер на секунды для всех
const plain = (v, max) => String(Array.isArray(v) ? v[0] : v ?? '').replace(/<[^<>]*>/g, ' ').replace(/https?:\/\/\S+/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&')
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, ' ')
  .replace(/\s+/g, ' ').trim().slice(0, max);
function about(id) {
  if (!abouts.has(id)) {
    const job = iaJson(`/metadata/${encodeURIComponent(id)}/metadata`).then(({ result: m }) => {
      if (!m) return null;
      const subjects = [].concat(m.subject ?? []).flatMap((x) => String(x).split(/[;,]/)).map((x) => plain(x, 30)).filter(Boolean);
      return { id, title: plain(m.title, 120), year: plain(m.year || m.date, 4), runtime: plain(m.runtime, 20), desc: plain(m.description, 600), genres: [...new Set(subjects)].slice(0, 4) };
    });
    job.catch(() => abouts.delete(id));
    abouts.set(id, job);
    if (abouts.size > 500) abouts.delete(abouts.keys().next().value);
  }
  return abouts.get(id);
}

// Поиск по YouTube официальным способом (YouTube Data API). Бесплатно — 100 поисков в сутки на весь сайт, поэтому ответы сутки помним.
const ytFound = new Map(); // запрос → Promise<[{ id, title, by }]>
function searchYt(q) {
  if (!ytFound.has(q)) {
    const params = new URLSearchParams({ part: 'snippet', type: 'video', videoEmbeddable: 'true', videoSyndicated: 'true', maxResults: '12', q });
    const job = fetch(`https://www.googleapis.com/youtube/v3/search?${params}`, {
      headers: { 'x-goog-api-key': process.env.YOUTUBE_API_KEY.trim() }, // не в адресе: адреса попадают в журналы
      signal: AbortSignal.timeout(10000),
    }).then(async (r) => {
      if (!r.ok) throw new Error(`${r.status} ${plain(await r.text(), 300)}`);
      return (await r.json()).items.filter((x) => YT_ID.test(x.id?.videoId))
        .map((x) => ({ id: x.id.videoId, title: plain(x.snippet.title, 120), by: plain(x.snippet.channelTitle, 60) }));
    });
    job.catch(() => ytFound.delete(q)); // сбой не запоминаем
    ytFound.set(q, job);
    setTimeout(() => ytFound.delete(q), 864e5).unref();
    if (ytFound.size > 300) ytFound.delete(ytFound.keys().next().value);
  }
  return ytFound.get(q);
}

// Анимированные эмодзи Noto от Google (CC BY 4.0) в формате Lottie, как стикеры-эмодзи в Telegram.
// Берём через наш сервер: телефон не ходит на сторонний адрес, а один и тот же смайлик не качаем повторно.
const NOTO = 'https://fonts.gstatic.com/s/e/notoemoji/latest/';
const EMOJI_CODE = /^[0-9a-f]{2,6}(_[0-9a-f]{2,6}){0,9}$/; // кодовые точки эмодзи: 1f602, 2764_fe0f, 1f468_200d_1f469
const emojiCache = new Map(); // код → Promise<{ body, gz } | null>; null — у этого смайлика нет анимации
function notoEmoji(code) {
  if (!emojiCache.has(code)) {
    const get = async (c) => {
      const r = await fetch(`${NOTO}${c}/lottie.json`, { signal: AbortSignal.timeout(10000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`fonts.gstatic.com ${r.status}`);
      return bodyOf(r, 1e6);
    };
    // ❤️ у Google может лежать и как 2764_fe0f, и как 2764
    const job = get(code).then((b) => b || (code.includes('_fe0f') ? get(code.replaceAll('_fe0f', '')) : null))
      .then((b) => b && { body: b, gz: zlib.gzipSync(b) });
    job.catch(() => emojiCache.delete(code)); // сбой сети не запоминаем
    emojiCache.set(code, job);
    if (emojiCache.size > 300) emojiCache.delete(emojiCache.keys().next().value); // ~300 × 50 КБ памяти максимум
  }
  return emojiCache.get(code);
}

// Обложка фильма для результатов поиска: archive.org сам делает картинку для каждого фильма.
// Через наш сервер, как и всё с archive.org; помним последние 200 (это ~2–4 МБ памяти).
const posters = new Map(); // id → Promise<{ type, body } | null>
const POSTER_TYPES = ['image/jpeg', 'image/png', 'image/gif', 'image/webp'];
function poster(id) {
  if (!posters.has(id)) {
    const job = fetch(`${IA}/services/img/${encodeURIComponent(id)}`, { signal: AbortSignal.timeout(10000) }).then(async (r) => {
      const type = (r.headers.get('content-type') || '').split(';')[0];
      if (!r.ok || !POSTER_TYPES.includes(type)) {
        r.body?.cancel();
        return null; // не картинка
      }
      const body = await bodyOf(r, 300e3);
      return body && { type, body };
    });
    job.catch(() => posters.delete(id)); // сбой сети не запоминаем
    posters.set(id, job);
    if (posters.size > 200) posters.delete(posters.keys().next().value);
  }
  return posters.get(id);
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
  // Субтитры: у многих фильмов есть .srt (чаще автоматическое «asr»-распознавание речи, по-английски)
  const subs = files.filter((f) => isSubPath(f.name) && Number(f.size) <= SUB_MAX).slice(0, 5).map((f) => ({
    url: `/sub?${new URLSearchParams({ id, file: f.name })}`,
    label: /\.asr\./i.test(f.name) ? 'English (авто)' : /\.vtt$/i.test(f.name) ? 'Субтитры (vtt)' : 'Субтитры',
  }));
  return {
    pick,
    subs,
    options: list.map(({ h, f }) => ({
      url: videoPath(id, f.name),
      label: [h ? `${h}p` : f.format, sizeLabel(f.size)].filter(Boolean).join(' · '),
    })),
  };
}

// Субтитры: .srt и .vtt небольшого размера; .srt превращаем в WebVTT, который понимает <track>.
const SUB_MAX = 500e3;
const isSubPath = (name) => typeof name === 'string' && name.length <= 200 && /^[^/\\]+\.(srt|vtt)$/i.test(name) && name !== '.' && !name.includes('..');
const subCache = new Map(); // «id/файл» → Promise<текст WebVTT>
function subtitles(id, file) {
  const key = `${id}/${file}`;
  if (!subCache.has(key)) {
    const job = fetch(`${IA}/download/${encodeURIComponent(id)}/${encodeURIComponent(file)}`, { signal: AbortSignal.timeout(10000) }).then(async (r) => {
      if (!r.ok) { r.body?.cancel(); return null; }
      const text = (await bodyOf(r, SUB_MAX))?.toString('utf8').replace(/^\uFEFF/, '');
      if (!text) return null;
      if (/^WEBVTT/.test(text)) return text;
      return 'WEBVTT\n\n' + text.replace(/\r\n?/g, '\n').replace(/(\d\d:\d\d:\d\d)[,.](\d{1,3})(?!\d)/g, (_, t, ms) => `${t}.${ms.padEnd(3, '0')}`) // у archive.org бывает «45,77»: WebVTT требует ровно три цифры;
    });
    job.catch(() => subCache.delete(key));
    subCache.set(key, job);
    if (subCache.size > 50) subCache.delete(subCache.keys().next().value);
  }
  return subCache.get(key);
}

const ID = /^\w[\w.-]{0,99}$/; // идентификатор archive.org; первый символ не точка, иначе «..» выходит из /download/

// Форматы, которые открывает iPhone (webm — с iOS 17.4). ogv, mkv, avi, mpg он не воспроизводит.
const PLAYABLE = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
const ext = (name) => (/\.(\w+)$/.exec(name) || [])[1]?.toLowerCase();

function isVideoPath(name) {
  // до 200 символов: закодированная ссылка (кириллица ×6) должна уложиться в 4 КБ запроса /state
  return typeof name === 'string' && name.length <= 200 && Object.hasOwn(PLAYABLE, ext(name))
    && !name.split('/').some((s) => s === '' || s === '.' || s === '..');
}

// Видео идёт через наш сервер: у части зрителей archive.org не открывается напрямую.
// Бесплатный Render отдаёт 5 ГБ в месяц на весь сайт, а потом выключает его до следующего месяца: один человек не должен потратить всё за вечер.
// shortcut: 5 ГБ — это несколько фильмов на всех; при частом просмотре нужен платный тариф или фильмы прямо с archive.org.
const FILM_DAY = 3e9; // фильмы на человека в сутки: полнометражный в хорошем качестве с перемотками
const OUT_DAY = 500e6; // всё остальное: страницы, фото, голосовые
const MAX_STREAMS = 20; // несколько пар зрителей; браузер держит 1–2 потока на видео
let streams = 0;

// Кто пришёл: аккаунт, а без входа — адрес. По одному адресу судить нельзя: у мобильных операторов он один на сотни людей.
const whoOf = (req) => accounts.uidFrom(req) || accounts.ipOf(req);

// Сколько соединений держит один человек: он не займёт все потоки видео или все места в комнатах.
const held = new Map();
function hold(req, res, kind, max) {
  const key = `${kind}:${whoOf(req)}`;
  const n = held.get(key) || 0;
  if (n >= max) return false;
  held.set(key, n + 1);
  res.on('close', () => (held.get(key) > 1 ? held.set(key, held.get(key) - 1) : held.delete(key)));
  return true;
}

function proxyVideo(req, res, id, file) {
  const day = `film:${whoOf(req)}`;
  if (accounts.overDay(day, FILM_DAY)) return res.writeHead(429).end();
  if (streams >= MAX_STREAMS || !hold(req, res, 'video', 6)) return res.writeHead(503).end();
  streams++;
  res.film = true;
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
      const film = Readable.fromWeb(r.body);
      film.on('data', (c) => { if (accounts.overDay(day, FILM_DAY, c.length)) film.destroy(new Error('суточный запас зрителя исчерпан')); });
      film.on('error', (e) => {
        if (!res.destroyed) console.error('video proxy stream:', id, JSON.stringify(file), e.message);
        res.destroy();
      }).pipe(res);
    })
    .catch((e) => {
      clearTimeout(waiting);
      if (!res.destroyed) fail(e.message); // зритель сам закрыл соединение: это не ошибка
    });
}

function replyJson(res, job, from = 'archive.org') {
  job.then(
    (data) => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data)),
    (e) => {
      console.error(`${from}:`, e.message);
      res.writeHead(502).end();
    },
  );
}

// Чат. Сервер помнит последние сообщения комнаты: для истории вошедшему позже и чтобы менять/удалять мог только автор.
const MAX_MSGS = 200;
const REACTIONS = ['❤️', '😂', '😮', '😢', '👍', '🔥'];
const parseJson = (body) => { try { return JSON.parse(body) || {}; } catch { return {}; } };
// Без управляющих символов, половинок смайликов (их не примет база) и «переворачивающих» текст (RLO и т. п.); склейку смайликов (ZWJ) не трогаем.
const chatText = (t) => {
  const s = typeof t === 'string' ? t.replace(/[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/gu, '').trim() : '';
  return s.length <= 500 ? s : '';
};
// Цитата: начало сообщения. Смайлик на границе не режем пополам: половину база не принимает, и ответ не сохранялся.
const quoteOf = (t) => t.slice(0, 100).replace(/\p{Cs}/gu, '');

// Сообщение так, как его видит зритель c: «моё», прочитано ли, какие реакции его.
function chatEvent(m, c) {
  const mine = m.pid === c.pid;
  const ev = { type: 'chat', id: m.id, text: m.text, mine, from: m.pid, name: m.name, at: m.at };
  if (m.ava) ev.ava = m.ava;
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

// Личная переписка хранится в базе. Пишем в фоне и по очереди: собеседник видит сообщение сразу, а правка не обгонит само сообщение.
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
function persist(r, op) {
  r.saving = (r.saving || Promise.resolve()).then(async () => {
    for (const wait of [1000, 5000, 20000, 0]) { // база моргнула — пробуем ещё, но не вечно
      try { return await op(); } catch (e) {
        if (!wait) return console.error('переписка не сохранена:', e.message);
        await sleep(wait);
      }
    }
  });
}
function saveMsg(r, m, buf) {
  if (!r.dm || m.queued) return; // запись уже ждёт очереди и возьмёт самое новое состояние: 20 правок подряд не станут тысячами записей
  m.queued = true;
  persist(r, () => {
    m.queued = false;
    return social.saveMsg(r.dm, {
      n: m.id, author: m.uid, at: new Date(m.at).toISOString(), text: m.text, type: m.media?.type ?? null, dur: m.media?.dur ?? null, reply: m.reply ?? null,
      reacts: Object.fromEntries([...m.reacts].map(([emoji, who]) => [emoji, [...who]])), edited: Boolean(m.edited), deleted: Boolean(m.deleted), seen: Boolean(m.seen),
      ...(m.deleted ? { voice: null } : buf && { voice: buf.toString('base64') }), // при правке и реакции поля voice нет: запись остаётся как была
    });
  });
}
const fromRow = (x) => ({
  id: x.n, uid: x.author, pid: pidOf(x.author), name: x.user?.name || 'Гость', ava: accounts.avatarUrl(x.author, x.user), at: Date.parse(x.at), text: x.text, reply: x.reply,
  reacts: new Map(Object.entries(x.reacts).map(([emoji, who]) => [emoji, new Set(who)])), edited: x.edited, deleted: x.deleted, seen: x.seen,
  ...(x.type && { media: { kind: 'voice', type: x.type, dur: x.dur, buf: null } }), // сам звук берём из базы, когда нажмут ▶
});

// Новое сообщение (текст или файл); reply — номер сообщения, на которое отвечают.
function addMsg(r, from, fields, reply) {
  const q = reply !== undefined && r.msgs.get(reply);
  if (reply !== undefined && !q) return false;
  r.lastMsg = Math.max((r.lastMsg || 0) + 1, r.dm ? Date.now() : 0); // в личном чате номер — время: старый и новый сервер при обновлении сайта не выдадут одинаковый
  const msg = { id: r.lastMsg, pid: from.pid, uid: from.uid, name: from.name, ...(from.ava && { ava: from.ava }), at: Date.now(), reacts: new Map(), ...fields };
  if (q) msg.reply = { id: q.id, name: q.name, text: q.deleted ? '' : q.media ? mediaLabel(q) : quoteOf(q.text) }; // цитата на момент ответа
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
  for (const c of r.clients) if (!r.muted.has(c.pid + msg.pid)) send(c, chatEvent(msg, c));
  saveMsg(r, msg, msg.media?.buf);
  return true;
}

// Голосовые и фото комнат живут в памяти сервера, поэтому их объём ограничен; файлы пропадают вместе с комнатой и при перезапуске.
// shortcut: голосовые личных чатов лежат в самой базе (бесплатно 500 МБ на всё); вынести в Supabase Storage, когда займут заметную часть.
const MAX_FILE = 2 * 1024 * 1024;
const ROOM_MEDIA = 20 * 1024 * 1024;
const ALL_MEDIA = 150 * 1024 * 1024; // бесплатный Render даёт 512 МБ памяти на всё
const VOICE_DAY = 30e6; // голосовых в личных чатах на человека в сутки: это больше часа записи
const MEDIA_TYPES = { photo: ['image/jpeg'], voice: ['audio/mp4', 'audio/x-m4a', 'audio/aac', 'audio/webm', 'audio/ogg', 'audio/mpeg'] };
let uploading = 0; // байты загрузок, которые ещё идут: тоже занимают память
const totalMedia = () => uploading + [...rooms.values()].reduce((sum, r) => sum + r.mediaBytes, 0);
function dropMedia(r, m) {
  if (!m.media?.buf) return;
  r.mediaBytes -= m.media.buf.length;
  m.media.buf = null;
  if (!(r.dm && social.stored)) m.media.gone = true; // из личного чата запись достанем из базы
}

function removeMsg(r, m) {
  m.deleted = true;
  m.text = '';
  dropMedia(r, m);
  m.reacts.clear();
  saveMsg(r, m);
  for (const o of r.msgs.values()) if (o.reply?.id === m.id) { o.reply.text = ''; saveMsg(r, o); } // удалённое не остаётся в цитатах
  for (const c of r.clients) send(c, { type: 'delete', msg: m.id });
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
    const fresh = [...r.msgs.values()].filter((old) => old.id <= m.id && old.pid !== from.pid && !old.seen);
    for (const old of fresh) old.seen = true;
    if (r.dm && fresh.length) persist(r, () => social.markSeen(r.dm, r.dm.find((id) => id !== from.uid), m.id));
    for (const c of r.clients) if (c.pid !== from.pid) send(c, { type: 'seen', upTo: m.id });
    return true;
  }
  if (!m || m.deleted) return false;
  if (action === '/react') {
    if (!REACTIONS.includes(x.emoji) || typeof x.on !== 'boolean') return false;
    const who = m.reacts.get(x.emoji) || new Set();
    x.on ? who.add(from.pid) : who.delete(from.pid);
    who.size ? m.reacts.set(x.emoji, who) : m.reacts.delete(x.emoji);
    saveMsg(r, m);
    for (const c of r.clients) send(c, { type: 'react', msg: m.id, reacts: reactsFor(m, c) });
    return true;
  }
  if (m.pid !== from.pid) return false; // менять и удалять можно только своё
  if (action === '/edit') {
    const text = chatText(x.text);
    if (!text || m.media) return false;
    m.text = text;
    m.edited = true;
    saveMsg(r, m);
    for (const o of r.msgs.values()) if (o.reply?.id === m.id) { o.reply.text = quoteOf(text); saveMsg(r, o); }
    for (const c of r.clients) send(c, { type: 'edit', msg: m.id, text });
    return true;
  }
  removeMsg(r, m); // /delete
  return true;
}

// В открытую комнату входит кто угодно: любой может пожаловаться на человека или его сообщение, а выгнать — только тот, кто её открыл. Возвращает код ответа.
function moderate(req, r, from, action, body) {
  const x = parseJson(body);
  const who = [...r.clients, ...r.msgs.values()].find((y) => y.pid === x.pid); // мог написать и уйти
  if (!r.owner || !who || who.pid === from.pid) return 400;
  if (action === '/kick') {
    if (from.pid !== r.owner) return 403;
    r.banned.add(who.pid);
    for (const c of r.clients) {
      if (c.pid !== who.pid) continue;
      send(c, { type: 'kicked' });
      r.clients.delete(c); // сразу, а не когда закроется соединение: иначе успел бы написать ещё
      c.end();
    }
    for (const m of r.msgs.values()) if (m.pid === who.pid && !m.deleted) removeMsg(r, m);
    announceViewers(r);
    return 204;
  }
  const m = r.msgs.get(x.msg);
  if (m && m.pid !== who.pid) return 400; // чужие слова этому человеку не приписать
  if (r.muted.has(from.pid + who.pid)) return 204; // уже жаловался
  if (accounts.overDay(`report:${whoOf(req)}`, 20, 1)) return 429;
  r.muted.add(from.pid + who.pid); // его сообщений жалобщик больше не увидит, пока комната жива
  const person = (y) => { const nick = accounts.cached(y.uid)?.nick; return y.name + (nick ? `, @${nick}` : ''); };
  const why = cleanText(x.why, 200);
  accounts.report([
    `Жалоба из открытой комнаты «${r.title}»`,
    `На кого: ${person(who)}`,
    ...(m ? [`Сообщение: ${m.deleted ? 'уже удалено' : m.media ? mediaLabel(m) + (m.media.buf ? '' : ' (файл уже не хранится)') : m.text}`] : []),
    ...(why ? [`Что случилось: ${why}`] : []),
    `Кто жалуется: ${person(from)}`,
  ], m?.media);
  return 204;
}

const CHAT_ACTIONS = ['/chat', '/react', '/seen', '/edit', '/delete'];

const ROOM_ROUTES = new Set(['/events', '/media', '/upload', '/state', '/typing', '/burst', '/signal', '/kick', '/report', ...CHAT_ACTIONS]);

// Тело небольшого POST-запроса; больше 4 КБ — 413.
function readBody(req, res, done, max = 4096) {
  let body = '';
  req.setEncoding('utf8'); // иначе буква, разрезанная между кусками, портится
  req.on('data', (c) => {
    body += c;
    if (body.length > max) tooBig(req, res);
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

let trustUntil = 0;
function handle(req, res) {
  let u;
  try { u = new URL(req.url, 'http://localhost'); } catch { return res.writeHead(400).end(); }

  if (req.method === 'GET' && files[u.pathname]) {
    const f = files[u.pathname];
    const gzip = f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '');
    return res.writeHead(200, {
      ...PAGE_HEADERS,
      ...(u.pathname === '/yt' && YT_HEADERS),
      'content-type': f.type,
      'cache-control': f.cache,
      vary: 'accept-encoding',
      ...(gzip && { 'content-encoding': 'gzip' }),
    }).end(gzip ? f.gz : f.body);
  }

  // Аккаунт из cookie сервер ещё не видел (перезапускался): спрашиваем базу, есть ли он и тот ли у него пароль.
  // База не ответила — полминуты верим одной подписи, чтобы фильмы шли и без неё.
  const uid = accounts.uidFrom(req);
  if (uid && accounts.cached(uid) === undefined && !req.userLoaded && Date.now() > trustUntil) {
    req.userLoaded = true;
    accounts.load(uid).catch((e) => { trustUntil = Date.now() + 30e3; console.error('аккаунт:', e.message); }).finally(() => { if (!res.destroyed) serve(req, res); });
    return;
  }
  // Один человек не завалит запросами сервер, базу и archive.org: самый активный вечер с фильмом, поиском и чатом — до ~1500 за 10 минут.
  if (accounts.tooMany(`all:${whoOf(req)}`, 3000)) return accounts.fail(res, 429, 'Слишком много запросов. Подождите 10 минут.');

  // Поиск и фильмы через наш сервер — только вошедшим, как и комнаты: cookie SameSite=Lax чужой сайт не пришлёт.
  if (accounts.required && ['/search', '/movie', '/video', '/poster', '/sub', '/api/browse', '/api/about', '/api/yt'].includes(u.pathname) && !uid) return res.writeHead(401).end();

  if (req.method === 'GET' && u.pathname === '/search') {
    const q = (u.searchParams.get('q') || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim(); // спецсимволы ломают язык запросов archive.org
    if (!q || q.length > 100) return res.writeHead(400).end();
    return replyJson(res, searchMovies(q, u.searchParams.get('n') === '12' ? 12 : 5)); // 12 — главная, 5 — подсказки в комнате
  }
  const emoji = req.method === 'GET' && /^\/emoji\/(.+)\.json$/.exec(u.pathname);
  if (emoji) {
    if (!EMOJI_CODE.test(emoji[1])) return res.writeHead(400).end();
    return notoEmoji(emoji[1]).then((a) => {
      if (!a) return res.writeHead(404, { 'cache-control': 'public, max-age=86400' }).end();
      const gzip = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
      res.writeHead(200, {
        'content-type': 'application/json', 'cache-control': 'public, max-age=604800', vary: 'accept-encoding',
        ...(gzip && { 'content-encoding': 'gzip' }),
      }).end(gzip ? a.gz : a.body);
    }, (e) => {
      console.error('эмодзи:', e.message);
      res.writeHead(502).end();
    });
  }
  if (req.method === 'GET' && u.pathname === '/api/browse') return replyJson(res, browse());
  if (req.method === 'GET' && u.pathname === '/api/yt') {
    const q = (u.searchParams.get('q') || '').replace(/\s+/g, ' ').trim().toLowerCase();
    if (!q || q.length > 100) return res.writeHead(400).end();
    if (!process.env.YOUTUBE_API_KEY) return res.writeHead(503).end();
    if (!ytFound.has(q) && accounts.overDay(`yt:${whoOf(req)}`, 30, 1)) return res.writeHead(429).end(); // один человек не потратит поиски всего сайта
    return replyJson(res, searchYt(q), 'YouTube');
  }
  if (req.method === 'GET' && u.pathname === '/api/about') {
    const id = u.searchParams.get('id') || '';
    if (!ID.test(id)) return res.writeHead(400).end();
    return about(id).then((a) => (a ? replyJson(res, Promise.resolve(a)) : res.writeHead(404).end()), (e) => {
      console.error('archive.org:', e.message);
      res.writeHead(502).end();
    });
  }
  if (req.method === 'GET' && u.pathname === '/movie') {
    const id = u.searchParams.get('id') || '';
    if (!ID.test(id)) return res.writeHead(400).end();
    return replyJson(res, movieOptions(id));
  }
  if (req.method === 'GET' && u.pathname === '/poster') {
    const id = u.searchParams.get('id') || '';
    if (!ID.test(id)) return res.writeHead(400).end();
    return poster(id).then((p) => (p
      ? res.writeHead(200, { 'content-type': p.type, 'cache-control': 'public, max-age=604800', 'x-content-type-options': 'nosniff' }).end(p.body)
      : res.writeHead(404, { 'cache-control': 'public, max-age=86400' }).end()), (e) => {
      console.error('обложка:', e.message);
      res.writeHead(502).end();
    });
  }
  if (req.method === 'GET' && u.pathname === '/sub') {
    const id = u.searchParams.get('id') || '';
    const file = u.searchParams.get('file') || '';
    if (!ID.test(id) || !isSubPath(file)) return res.writeHead(400).end();
    return subtitles(id, file).then((text) => (text
      ? res.writeHead(200, { 'content-type': 'text/vtt; charset=utf-8', 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' }).end(text)
      : res.writeHead(404).end()), (e) => {
      console.error('субтитры:', e.message);
      res.writeHead(502).end();
    });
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

  if (/^\/api\/(films?|review|reply)$/.test(u.pathname)) return reviews.route(req, res, u); // оценки и отзывы о фильмах
  if (/^\/api\/(nick|find|dm|friends?(\/(accept|decline))?|stor(y|ies))$|^\/story\//.test(u.pathname)) return social.route(req, res, u); // друзья и истории
  if (/^\/(api|avatar)\//.test(u.pathname)) return accounts.route(req, res, u);

  if (!ROOM_ROUTES.has(u.pathname)) {
    if (req.method !== 'GET') return res.writeHead(404).end();
    return res.writeHead(404, { ...PAGE_HEADERS, 'content-type': 'text/html; charset=utf-8' }).end(NOT_FOUND);
  }
  const name = u.searchParams.get('room') || '';
  const id = u.searchParams.get('id') || '';
  if (!ROOM.test(name) || !id || id.length > 64) return res.writeHead(400).end();
  const r = rooms.get(name);
  // Действовать в комнате может только тот, кто в ней, и с того же аккаунта: один секретный id без cookie ничего не даст.
  const found = r && [...r.clients].find((c) => c.id === id);
  const from = found && (!found.uid || found.uid === uid) ? found : undefined;

  if (req.method === 'GET' && u.pathname === '/events') {
    if (!uid && accounts.required) return res.writeHead(401).end(); // cookie подписан сервером: подделать нельзя
    const user = uid && accounts.cached(uid); // вошёл в аккаунт: в комнате его имя и фото оттуда
    const peer = u.searchParams.get('with') || '';
    if (name.startsWith('dm-')) { // личный чат: только двое друзей, имя комнаты сверяем с парой
      if (!uid) return res.writeHead(401).end();
      if (!/^[0-9a-f-]{36}$/.test(peer) || social.dmRoom(uid, peer) !== name) return res.writeHead(403).end();
      const live = rooms.get(name)?.dm; // чат уже в памяти; иначе поднимаем переписку из базы
      if (!req.friendOk || !(live || req.past)) {
        Promise.all([social.areFriends(uid, peer), live ? null : social.history(uid, peer)]).then(([ok, past]) => {
          if (res.destroyed) return;
          if (!ok) return res.writeHead(403).end();
          req.friendOk = true;
          req.past = past;
          serve(req, res);
        }, (e) => {
          console.error('личный чат:', e.message);
          if (!res.destroyed) res.writeHead(502).end();
        });
        return;
      }
    }
    if (!hold(req, res, 'events', 12)) return res.writeHead(429).end(); // соединений с комнатами у одного человека
    const room = getRoom(name, u.searchParams.get('mode'), u.searchParams.get('title'));
    if (!room) return res.writeHead(503).end(); // слишком много комнат
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    });
    if (name.startsWith('dm-') && !room.dm) {
      room.dm = [uid, peer];
      for (const x of req.past) room.msgs.set(x.n, fromRow(x));
      room.lastMsg = req.past.at(-1)?.n;
    }
    res.id = id;
    res.uid = uid;
    // В личном чате и в открытой комнате человек — это аккаунт: свои сообщения остаются своими и после перезагрузки, и с другого телефона,
    // а выгнанный не вернётся, обновив страницу. Без аккаунта (сайт запущен без базы) человек — это открытая страница.
    const open = room.mode === 'public';
    res.pid = pidOf((room.dm || open) && uid || id);
    if (open) room.owner ??= res.pid; // открытую комнату создаёт только запрос с mode=public, и первый вошедший — тот, кто её открыл
    const banned = room.banned.has(res.pid);
    // shortcut: комнату по приглашению защищает только длинный случайный код в ссылке; пароль комнаты — если ссылки начнут утекать.
    if (banned || room.clients.size >= MAX_CLIENTS) { // размер — только защита памяти сервера, людей по ссылке не ограничиваем
      send(res, { type: banned ? 'kicked' : 'full' });
      if (!room.clients.size) leaveRoom(name, room); // пустую комнату не держим вечно
      return res.end();
    }
    res.name = user?.name || cleanText(u.searchParams.get('name'), 24) || 'Гость';
    res.ava = accounts.avatarUrl(uid, user);
    room.clients.add(res);
    if (room.state) send(res, snapshot(room.state));
    announceViewers(room);
    for (const m of room.msgs.values()) if (!room.muted.has(res.pid + m.pid)) send(res, chatEvent(m, res)); // история чата для вошедшего
    const ping = setInterval(() => {
      if (res.writableEnded) return res.destroy(); // уже попрощались (выгнали, вышел из аккаунта), а телефон завис и ответ не дочитал
      if (uid && accounts.uidFrom(req) !== uid) return res.end(); // пароль сменили или аккаунт удалили: этот вход больше не действует
      res.write(': ping\n\n'); // хостинги рвут молчащие соединения
    }, 25000);
    req.on('close', () => {
      clearInterval(ping);
      room.clients.delete(res);
      leaveRoom(name, room);
    });
    return;
  }

  if (req.method === 'GET' && u.pathname === '/media') {
    const m = from && r.msgs.get(Number(u.searchParams.get('msg')));
    if (!m?.media || m.deleted || m.media.gone) return res.writeHead(404).end(); // файлы комнаты видят только те, кто в ней
    const out = (buf) => res.writeHead(200, {
      'content-type': m.media.type,
      'content-length': buf.length,
      'cache-control': 'private, max-age=86400',
      'x-content-type-options': 'nosniff',
    }).end(buf);
    if (m.media.buf) return out(m.media.buf);
    return social.voice(r.dm, m.id).then((v) => (v ? out(Buffer.from(v, 'base64')) : res.writeHead(404).end()), (e) => {
      console.error('голосовое:', e.message);
      res.writeHead(502).end();
    });
  }

  if (req.method !== 'POST') return res.writeHead(404).end();
  if (!from) return res.writeHead(400).end();
  if (!allow(from)) return res.writeHead(429).end();
  // Личная переписка остаётся в базе, а места там 500 МБ на весь сайт.
  if (r.dm && ['/chat', '/upload'].includes(u.pathname) && accounts.overDay(`dm:${uid}`, 3000, 1)) return res.writeHead(429).end();

  if (u.pathname === '/upload') {
    const kind = u.searchParams.get('kind');
    const type = (req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!Object.hasOwn(MEDIA_TYPES, kind) || !MEDIA_TYPES[kind].includes(type) || (r.dm && kind === 'photo')) return res.writeHead(415).end(); // в личных чатах только голосовые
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
      if (totalMedia() + buf.length > ALL_MEDIA || (r.dm && accounts.overDay(`voice:${uid}`, VOICE_DAY, buf.length))) return res.writeHead(507).end();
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
    if (!r.clients.has(from)) return res.writeHead(400).end(); // пока присылал запрос, вышел или его выгнали
    if (u.pathname === '/kick' || u.pathname === '/report') return res.writeHead(moderate(req, r, from, u.pathname, body)).end();
    if (u.pathname === '/typing') {
      // от спама «печатает» защищает общий лимит allow(): не больше ~3 действий в секунду
      for (const c of r.clients) if (c.pid !== from.pid) send(c, { type: 'typing', from: from.pid, name: from.name });
      return res.writeHead(204).end();
    }
    if (u.pathname === '/signal') { // видеозвонок: сервер только передаёт служебные сообщения (приглашение, описание соединения WebRTC), картинка и звук идут напрямую
      let b;
      try { b = JSON.parse(body); } catch { return res.writeHead(400).end(); }
      const d = b?.data;
      const kinds = ['ring', 'join', 'offer', 'answer', 'bye'];
      if (!kinds.includes(d?.kind) || (d.sdp !== undefined && (typeof d.sdp !== 'string' || d.sdp.length > 20000))) return res.writeHead(400).end();
      const data = { kind: d.kind, ...(d.sdp && { sdp: d.sdp }) };
      const to = typeof b.to === 'string' ? b.to : '';
      const quiet = (c) => d.kind === 'ring' && r.muted.has(c.pid + from.pid); // пожаловался на звонящего — звонок не придёт
      for (const c of r.clients) if (c.pid !== from.pid && (!to || c.pid === to) && !quiet(c)) send(c, { type: 'signal', from: from.pid, name: from.name, me: c.pid, data });
      return res.writeHead(204).end();
    }
    if (u.pathname === '/burst') { // нажали на крупный смайлик: второй тоже видит «взрыв», как в Telegram
      let m;
      try { m = r.msgs.get(Number(JSON.parse(body).msg)); } catch {}
      if (!m || m.deleted || !m.text) return res.writeHead(400).end();
      for (const c of r.clients) if (c.id !== id) send(c, { type: 'burst', msg: m.id });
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
  }, u.pathname === '/signal' ? 24576 : 4096);
}

function serve(req, res) {
  try {
    handle(req, res);
  } catch (e) { // одна ошибка в запросе не должна ронять все комнаты
    console.error('request failed:', req.method, JSON.stringify(req.url), e);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
}
const server = http.createServer((req, res) => {
  if (req.headers['cf-connecting-ip']) { // без адреса зрителя приходят только проверки самого Render: их не считаем
    const day = `out:${whoOf(req)}`, was = req.socket.bytesWritten;
    if (accounts.overDay(day, OUT_DAY)) return accounts.fail(res, 429, 'Слишком много загрузок за сутки. Попробуйте завтра.');
    res.on('close', () => { if (!res.film) accounts.overDay(day, OUT_DAY, req.socket.bytesWritten - was); });
  }
  serve(req, res);
});

if (require.main === module) {
  // Ошибка внутри обработчика событий (не в самом запросе) тоже не должна ронять всех: пишем в лог и работаем дальше.
  process.on('uncaughtException', (e) => console.error('uncaught:', e));
  process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`HiKi: http://localhost:${port}`));
  // Бесплатный Render усыпляет сервер после 15 минут без входящих запросов, и первый зритель ждёт до минуты.
  // Запрос на свой публичный адрес идёт снаружи через Render и считается входящим. Адрес Render задаёт сам; локально не включается.
  // shortcut: сервер работает 24/7 и тратит ~744 из 750 бесплатных часов в месяц; второй бесплатный сервис в том же аккаунте их не уместит.
  const self = process.env.RENDER_EXTERNAL_URL;
  if (self) setInterval(() => fetch(`${self}/robots.txt`).catch((e) => console.error('не разбудил себя:', e.message)), 10 * 60 * 1000);
  setInterval(accounts.ping, 24 * 3600 * 1000).unref();
  setTimeout(accounts.sweep, 60 * 1000).unref(); // заморозка и удаление неактивных аккаунтов
  setInterval(accounts.sweep, 24 * 3600 * 1000).unref();
  // Render при обновлении сайта присылает SIGTERM: дописываем переписку, которая ещё не дошла до базы.
  process.on('SIGTERM', () => Promise.race([Promise.all([...rooms.values()].map((r) => r.saving)), sleep(10000)]).then(() => process.exit(0)));
  accounts.startBot(); // вебхук Telegram-бота для подтверждения номера
}

module.exports = server;
