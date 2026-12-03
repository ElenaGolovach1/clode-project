// Кино вдвоём: комнаты синхронизации видео. Без зависимостей, только Node.js.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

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
