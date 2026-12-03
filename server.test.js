const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const server = require('./server');

function reader(res) {
  const r = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  return async function next() {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (chunk.startsWith('data: ')) return JSON.parse(chunk.slice(6));
        continue;
      }
      buf += (await r.read()).value;
    }
  };
}

test('синхронизация: второй получает действие, новичок получает текущее состояние', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    server.closeAllConnections(); // открытые SSE-соединения иначе держат процесс, и упавший тест зависает
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;
  const post = (body, room = 'r1') =>
    fetch(`${base}/state?room=${room}&id=a`, { method: 'POST', body: JSON.stringify(body) });

  const b = reader(await fetch(`${base}/events?room=r1&id=b`));
  assert.deepStrictEqual(await b(), { type: 'viewers', n: 1 });

  assert.strictEqual((await post({ playing: true, time: 10, url: 'https://e.com/a.mp4' })).status, 204);
  const m = await b();
  assert.strictEqual(m.playing, true);
  assert.strictEqual(m.url, 'https://e.com/a.mp4');
  assert.ok(m.time >= 10 && m.time < 11);

  assert.strictEqual((await post({ playing: true, time: 1, url: 'javascript:alert(1)' })).status, 400);
  assert.strictEqual((await post({ playing: 'yes', time: 1 })).status, 400);
  assert.strictEqual((await post({ playing: true, time: 1 }, '../x')).status, 400);

  const c = reader(await fetch(`${base}/events?room=r1&id=c`));
  const s = await c();
  assert.strictEqual(s.url, 'https://e.com/a.mp4'); // ссылка сохраняется
  assert.ok(s.time >= 10);
  assert.deepStrictEqual(await c(), { type: 'viewers', n: 2 });

  // Русская буква разрезана между двумя кусками тела запроса.
  const url = 'https://e.com/фильм.mp4';
  const body = Buffer.from(JSON.stringify({ playing: false, time: 0, url }));
  const cut = body.indexOf(Buffer.from('ф')) + 1;
  const status = await new Promise((done, fail) => {
    const req = http.request(`${base}/state?room=r1&id=a`, { method: 'POST' }, (res) => done(res.statusCode));
    req.on('error', fail);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 50);
  });
  assert.strictEqual(status, 204);
  assert.strictEqual((await c()).url, url);

  // Чат: доходит всем в комнате, отправитель видит своё сообщение как «моё».
  const chat = (text, room = 'r1') =>
    fetch(`${base}/chat?room=${room}&id=c`, { method: 'POST', body: JSON.stringify({ text }) });
  const nextChat = async (next) => {
    for (;;) {
      const m = await next();
      if (m.type === 'chat') return m;
    }
  };
  assert.strictEqual((await chat('  привет  ')).status, 204);
  assert.deepStrictEqual(await nextChat(b), { type: 'chat', text: 'привет', mine: false });
  assert.deepStrictEqual(await nextChat(c), { type: 'chat', text: 'привет', mine: true });
  assert.strictEqual((await chat('   ')).status, 400);
  assert.strictEqual((await chat('я'.repeat(501))).status, 400);
  assert.strictEqual((await chat('привет', 'nobody-here')).status, 400);
});

test('поиск фильмов идёт через сервер к archive.org', async (t) => {
  const realFetch = globalThis.fetch;
  const asked = [];
  let archiveDown = false;
  // Подменяем только запросы сервера к archive.org; запросы теста к нашему серверу идут как обычно.
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://archive.org')) return realFetch(url, opts);
    asked.push(new URL(url));
    if (archiveDown) return new Response('', { status: 503 });
    if (String(url).includes('/advancedsearch.php')) {
      return Response.json({ response: { docs: [{ identifier: 'film-1', title: 'Nosferatu', year: 1922 }, { identifier: 'film-2', title: 'Без года' }] } });
    }
    return Response.json({ files: [
      { name: 'film.ogv', format: 'Ogg Video' },
      { name: 'film.mp4', format: 'MPEG4' },
      { name: 'dir/film 1.ia.mp4', format: 'h.264 IA' },
    ] });
  };
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    globalThis.fetch = realFetch;
    server.close();
  });
  const get = (path) => realFetch(`http://localhost:${server.address().port}${path}`);

  const found = await get('/search?q=' + encodeURIComponent('Носферату!'));
  assert.strictEqual(found.status, 200);
  assert.deepStrictEqual(await found.json(), [
    { id: 'film-1', title: 'Nosferatu', year: '1922' },
    { id: 'film-2', title: 'Без года', year: '' },
  ]);
  assert.strictEqual(asked[0].searchParams.get('q'), 'title:(Носферату) AND collection:feature_films AND mediatype:movies');

  const movie = await get('/movie?id=film-1');
  assert.strictEqual(await movie.json(), 'https://archive.org/download/film-1/dir/film%201.ia.mp4'); // h.264, путь закодирован

  assert.strictEqual((await get('/search?q=' + encodeURIComponent('!!!'))).status, 400);
  assert.strictEqual((await get('/search?q=' + 'a'.repeat(101))).status, 400);
  assert.strictEqual((await get('/movie?id=' + encodeURIComponent('../x'))).status, 400);

  archiveDown = true;
  assert.strictEqual((await get('/search?q=nosferatu')).status, 502);
  assert.strictEqual((await get('/movie?id=film-1')).status, 502);
});
