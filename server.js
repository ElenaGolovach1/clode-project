// Кино вдвоём: комнаты синхронизации видео. Без зависимостей, только Node.js.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const files = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/manifest.json': ['manifest.json', 'application/manifest+json'],
};
const ROOM = /^[a-z0-9-]{1,32}$/;
// shortcut: комнаты живут в памяти и пропадают, когда все вышли или сервер перезапустился; нужна база, если состояние должно жить дольше.
const rooms = new Map(); // имя -> { clients: Set<res>, state: { playing, time, url, at } | null }

function getRoom(name) {
  let r = rooms.get(name);
  if (!r) rooms.set(name, (r = { clients: new Set(), state: null }));
  return r;
}

// Текущая позиция с учётом того, сколько видео проиграло с момента последнего события.
function snapshot(s) {
  const time = s.time + (s.playing ? (Date.now() - s.at) / 1000 : 0);
  return { type: 'state', playing: s.playing, time, url: s.url };
}

function send(res, msg) {
  res.write(`data: ${JSON.stringify(msg)}\n\n`);
}

function announceViewers(r) {
  for (const c of r.clients) send(c, { type: 'viewers', n: r.clients.size });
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

async function iaJson(path) {
  const r = await fetch(IA + path, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(`archive.org ${r.status}`);
  return r.json();
}

async function searchMovies(q) {
  const params = new URLSearchParams([
    ['q', `title:(${q}) AND collection:feature_films AND mediatype:movies`],
    ['fl[]', 'identifier'], ['fl[]', 'title'], ['fl[]', 'year'],
    ['sort[]', 'downloads desc'], ['rows', '5'], ['output', 'json'],
  ]);
  const docs = (await iaJson(`/advancedsearch.php?${params}`)).response.docs;
  return docs.map((d) => ({ id: d.identifier, title: String(d.title), year: d.year ? String(d.year) : '' }));
}

async function movieUrl(id) {
  const files = (await iaJson(`/metadata/${encodeURIComponent(id)}`)).files || [];
  // h.264 играет везде; старый «512Kb MPEG4» Chrome на Android может не открыть, поэтому он последний.
  const rank = (f) => (/h\.264/i.test(f.format) ? 0 : /512kb/i.test(f.format) ? 2 : 1);
  const f = files.filter((f) => isMp4Path(f.name)).sort((a, b) => rank(a) - rank(b))[0];
  return f ? `/video?${new URLSearchParams({ id, file: f.name })}` : null;
}

const ID = /^\w[\w.-]{0,99}$/; // идентификатор archive.org; первый символ не точка, иначе «..» выходит из /download/

function isMp4Path(name) {
  // до 200 символов: закодированная ссылка (кириллица ×6) должна уложиться в лимит 2000 у parseState
  return typeof name === 'string' && name.length <= 200 && /\.mp4$/i.test(name)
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
    console.error('video proxy:', id, file, why);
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
      const out = { 'content-type': 'video/mp4', 'accept-ranges': 'bytes' };
      for (const h of ['content-length', 'content-range']) if (r.headers.has(h)) out[h] = r.headers.get(h);
      res.writeHead(r.status, out);
      Readable.fromWeb(r.body).on('error', () => res.destroy()).pipe(res);
    })
    .catch((e) => {
      clearTimeout(waiting);
      if (!res.destroyed) fail(e.message); // зритель сам закрыл соединение: это не ошибка
    });
}

function replyJson(res, job) {
  job.then(
    (data) => res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(data)),
    () => res.writeHead(502).end(),
  );
}

function parseChat(body) {
  let m;
  try { m = JSON.parse(body); } catch { return null; }
  const text = m && typeof m.text === 'string' ? m.text.trim() : '';
  return text && text.length <= 500 ? text : null;
}

const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && files[u.pathname]) {
    const [file, type] = files[u.pathname];
    res.writeHead(200, { 'content-type': type });
    fs.createReadStream(path.join(__dirname, 'public', file)).pipe(res);
    return;
  }

  if (req.method === 'GET' && u.pathname === '/search') {
    const q = (u.searchParams.get('q') || '').replace(/[^\p{L}\p{N}\s]/gu, ' ').trim(); // спецсимволы ломают язык запросов archive.org
    if (!q || q.length > 100) return res.writeHead(400).end();
    return replyJson(res, searchMovies(q));
  }
  if (req.method === 'GET' && u.pathname === '/movie') {
    const id = u.searchParams.get('id') || '';
    if (!ID.test(id)) return res.writeHead(400).end();
    return replyJson(res, movieUrl(id));
  }
  if (req.method === 'GET' && u.pathname === '/video') {
    const id = u.searchParams.get('id') || '';
    const file = u.searchParams.get('file') || '';
    if (!ID.test(id) || !isMp4Path(file)) return res.writeHead(400).end();
    return proxyVideo(req, res, id, file);
  }

  const name = u.searchParams.get('room') || '';
  const id = u.searchParams.get('id') || '';
  if (!ROOM.test(name) || !id || id.length > 64) return res.writeHead(400).end();

  if (req.method === 'GET' && u.pathname === '/events') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      'x-accel-buffering': 'no',
    });
    res.id = id;
    const r = getRoom(name);
    r.clients.add(res);
    if (r.state) send(res, snapshot(r.state));
    announceViewers(r);
    const ping = setInterval(() => res.write(': ping\n\n'), 25000); // хостинги рвут молчащие соединения
    req.on('close', () => {
      clearInterval(ping);
      r.clients.delete(res);
      if (r.clients.size) announceViewers(r);
      else rooms.delete(name);
    });
    return;
  }

  if (req.method === 'POST' && (u.pathname === '/state' || u.pathname === '/chat')) {
    let body = '';
    req.setEncoding('utf8'); // иначе буква, разрезанная между кусками, портится
    req.on('data', (c) => {
      body += c;
      if (body.length > 4096) req.destroy();
    });
    req.on('end', () => {
      const r = rooms.get(name);
      if (!r) return res.writeHead(400).end();

      if (u.pathname === '/chat') {
        const text = parseChat(body);
        if (!text) return res.writeHead(400).end();
        // shortcut: история чата не хранится, вошедший позже не видит старые сообщения; хранить последние N в комнате, если понадобится.
        for (const c of r.clients) send(c, { type: 'chat', text, mine: c.id === id });
        return res.writeHead(204).end();
      }

      const s = parseState(body, r.state);
      if (!s) return res.writeHead(400).end();
      r.state = s;
      const msg = snapshot(s);
      for (const c of r.clients) if (c.id !== id) send(c, msg); // отправителю эхо не шлём
      res.writeHead(204).end();
    });
    return;
  }

  res.writeHead(404).end();
});

if (require.main === module) {
  const port = process.env.PORT || 3000;
  server.listen(port, () => console.log(`Кино вдвоём: http://localhost:${port}`));
}

module.exports = server;
