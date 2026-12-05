const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const server = require('./server');

const pid = (id) => crypto.createHash('sha256').update(id).digest('hex').slice(0, 32);
const guest = (id) => ({ pid: pid(id), name: 'Гость' });

function reader(res) {
  const r = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  return async function next() {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (!chunk.startsWith('data: ')) continue;
        const m = JSON.parse(chunk.slice(6));
        if (m.type === 'viewers') { // номер «поколения» комнаты случайный: проверяем вид и убираем
          assert.match(m.epoch, /^[0-9a-f]{8}$/);
          delete m.epoch;
        }
        return m;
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
  const post = (body, room = 'r1', id = 'b') =>
    fetch(`${base}/state?room=${room}&id=${id}`, { method: 'POST', body: JSON.stringify(body) });

  const b = reader(await fetch(`${base}/events?room=r1&id=b`));
  assert.deepStrictEqual(await b(), { type: 'viewers', n: 1, mode: 'private', title: '', members: [guest('b')] }); // по умолчанию — для двоих

  // Управлять фильмом может только тот, кто в комнате (раньше хватало знать код комнаты).
  assert.strictEqual((await post({ playing: true, time: 1, url: 'https://evil.example/x.mp4' }, 'r1', 'a')).status, 400);

  assert.strictEqual((await post({ playing: true, time: 10, url: 'https://e.com/a.mp4' })).status, 204);

  assert.strictEqual((await post({ playing: true, time: 1, url: 'javascript:alert(1)' })).status, 400);
  assert.strictEqual((await post({ playing: 'yes', time: 1 })).status, 400);
  assert.strictEqual((await post({ playing: true, time: 1 }, '../x')).status, 400);

  const c = reader(await fetch(`${base}/events?room=r1&id=c`));
  const s = await c();
  assert.strictEqual(s.url, 'https://e.com/a.mp4'); // новичок получает текущий фильм и место
  assert.strictEqual(s.playing, true);
  assert.ok(s.time >= 10 && s.time < 11);
  assert.deepStrictEqual(await c(), { type: 'viewers', n: 2, mode: 'private', title: '', members: [guest('b'), guest('c')] });

  // Русская буква разрезана между двумя кусками тела запроса.
  const url = 'https://e.com/фильм.mp4';
  const body = Buffer.from(JSON.stringify({ playing: false, time: 0, url }));
  const cut = body.indexOf(Buffer.from('ф')) + 1;
  const status = await new Promise((done, fail) => {
    const req = http.request(`${base}/state?room=r1&id=b`, { method: 'POST' }, (res) => done(res.statusCode));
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
      if (m.type !== 'chat') continue;
      assert.ok(Math.abs(m.at - Date.now()) < 5000); // время отправки
      delete m.at;
      return m;
    }
  };
  assert.strictEqual((await chat('  привет  ')).status, 204);
  assert.deepStrictEqual(await nextChat(b), { type: 'chat', id: 1, text: 'привет', mine: false, from: pid('c'), name: 'Гость' });
  assert.deepStrictEqual(await nextChat(c), { type: 'chat', id: 1, text: 'привет', mine: true, from: pid('c'), name: 'Гость' });
  assert.strictEqual((await chat('   ')).status, 400);
  assert.strictEqual((await chat('я'.repeat(501))).status, 400);
  assert.strictEqual((await chat('привет', 'nobody-here')).status, 400);
  // Писать в чат может только тот, кто в комнате (a не подключён).
  assert.strictEqual((await fetch(`${base}/chat?room=r1&id=a`, { method: 'POST', body: '{"text":"hi"}' })).status, 400);

  // Комната для двоих: третьего не пускает, а переподключение того же человека пускает.
  const d = reader(await fetch(`${base}/events?room=r1&id=d`));
  assert.deepStrictEqual(await d(), { type: 'full' });
  const b2 = reader(await fetch(`${base}/events?room=r1&id=b`));
  assert.strictEqual((await b2()).type, 'state');
  const again = await b2();
  assert.strictEqual(again.n, 2); // b с двумя соединениями считается одним человеком
});

test('открытые комнаты, имена и «печатает»', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;
  const join = async (q) => reader(await fetch(`${base}/events?${new URLSearchParams(q)}`));

  const x = await join({ room: 'pub', id: 'x', mode: 'public', title: '  Ужасы\u0007 ', name: 'Аня\u0000' });
  assert.deepStrictEqual(await x(), { type: 'viewers', n: 1, mode: 'public', title: 'Ужасы', members: [{ pid: pid('x'), name: 'Аня' }] });
  await join({ room: 'priv', id: 'p' });
  // Второй не может поменять вид чужой комнаты.
  const y = await join({ room: 'pub', id: 'y', mode: 'private', name: 'Боря' });
  assert.strictEqual((await y()).mode, 'public');

  // В списке только открытые комнаты, где кто-то есть.
  assert.deepStrictEqual(await (await fetch(`${base}/rooms`)).json(), [{ room: 'pub', title: 'Ужасы', n: 2 }]);

  // «Печатает» получают все, кроме самого печатающего; посторонний сигнал слать не может.
  assert.strictEqual((await fetch(`${base}/typing?room=pub&id=x`, { method: 'POST' })).status, 204);
  assert.deepStrictEqual(await y(), { type: 'typing', from: pid('x'), name: 'Аня' });
  // x читает всё до следующего сообщения чата: своего «печатает» среди этого быть не должно.
  assert.strictEqual((await fetch(`${base}/chat?room=pub&id=y`, { method: 'POST', body: '{"text":"ok"}' })).status, 204);
  const seen = [];
  for (let m = await x(); m.type !== 'chat'; m = await x()) seen.push(m.type);
  assert.ok(!seen.includes('typing'), seen.join(','));
  assert.strictEqual((await fetch(`${base}/typing?room=pub&id=z`, { method: 'POST' })).status, 400);

  // Реакции: сервер считает их сам и шлёт каждому, какие из них его.
  const act = (path, body, id = 'x') => fetch(`${base}/${path}?room=pub&id=${id}`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.status);
  const next = async (read, type) => { for (;;) { const m = await read(); if (m.type === type) return m; } };
  assert.strictEqual(await act('react', { msg: 1, emoji: '🔥', on: true }), 204);
  assert.deepStrictEqual(await next(y, 'react'), { type: 'react', msg: 1, reacts: [{ emoji: '🔥', n: 1, mine: false }] });
  assert.deepStrictEqual(await next(x, 'react'), { type: 'react', msg: 1, reacts: [{ emoji: '🔥', n: 1, mine: true }] });
  assert.strictEqual(await act('react', { msg: 1, emoji: '<b>', on: true }), 400);
  assert.strictEqual(await act('react', { msg: 2, emoji: '🔥', on: true }), 400);
  assert.strictEqual(await act('react', { msg: 1, emoji: '🔥', on: 1 }), 400);
  assert.strictEqual(await act('react', { msg: 1, emoji: '🔥', on: true }, 'z'), 400);

  // Ответ на сообщение несёт цитату; ответ на несуществующее — 400.
  assert.strictEqual(await act('chat', { text: 'и я', reply: 1 }), 204);
  const answer = await next(y, 'chat');
  assert.deepStrictEqual(answer.reply, { id: 1, name: 'Боря', text: 'ok' });
  assert.strictEqual(answer.id, 2);
  assert.strictEqual(await act('chat', { text: 'и я', reply: 99 }), 400);

  // Прочитано: автору приходит «seen», читающему — нет.
  assert.strictEqual(await act('seen', { msg: 2 }, 'y'), 204);
  assert.deepStrictEqual(await next(x, 'seen'), { type: 'seen', upTo: 2 });

  // Менять и удалять можно только своё.
  assert.strictEqual(await act('edit', { msg: 1, text: 'чужое' }), 400);
  assert.strictEqual(await act('delete', { msg: 1 }), 400);
  assert.strictEqual(await act('edit', { msg: 1, text: 'окей' }, 'y'), 204);
  assert.deepStrictEqual(await next(x, 'edit'), { type: 'edit', msg: 1, text: 'окей' });
  assert.strictEqual(await act('edit', { msg: 1, text: '   ' }, 'y'), 400);
  assert.strictEqual(await act('delete', { msg: 1 }, 'y'), 204);
  assert.deepStrictEqual(await next(x, 'delete'), { type: 'delete', msg: 1 });
  assert.strictEqual(await act('react', { msg: 1, emoji: '🔥', on: true }), 400); // на удалённое не реагируют

  // Вошедший позже видит историю: удалённое без текста, цитата удалённого пустая, «прочитано» видит только автор.
  const w = await join({ room: 'pub', id: 'w', name: 'Вика' });
  const history = [];
  while (history.length < 2) {
    const m = await w();
    if (m.type === 'chat') history.push(m);
  }
  assert.strictEqual(history[0].deleted, true);
  assert.strictEqual(history[0].text, '');
  assert.strictEqual(history[0].reacts, undefined);
  assert.deepStrictEqual(history[1].reply, { id: 1, name: 'Боря', text: '' });
  assert.strictEqual(history[1].seen, undefined);
  assert.strictEqual(history[1].mine, false);

  // Фото и голосовые: загрузить может только участник, видеть файл — только участники комнаты.
  const up = (kind, body, type, q = '', id = 'x') => fetch(`${base}/upload?room=pub&id=${id}&kind=${kind}${q}`, { method: 'POST', headers: { 'content-type': type }, body }).then((r) => r.status);
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
  assert.strictEqual(await up('photo', jpeg, 'image/jpeg', '&reply=2'), 204);
  const photo = await next(w, 'chat');
  assert.deepStrictEqual([photo.text, photo.media, photo.reply.id], ['', { kind: 'photo' }, 2]);
  const got = await fetch(`${base}/media?room=pub&id=w&msg=${photo.id}`);
  assert.strictEqual(got.headers.get('content-type'), 'image/jpeg');
  assert.deepStrictEqual(Buffer.from(await got.arrayBuffer()), jpeg);
  assert.strictEqual((await fetch(`${base}/media?room=pub&id=stranger&msg=${photo.id}`)).status, 404);
  assert.strictEqual(await up('photo', Buffer.from('<html>'), 'image/jpeg'), 400); // не JPEG
  assert.strictEqual(await up('photo', jpeg, 'text/html'), 415);
  assert.strictEqual(await up('photo', jpeg, 'image/jpeg', '', 'z'), 400); // не участник
  assert.strictEqual(await up('voice', Buffer.alloc(2 * 1024 * 1024 + 1), 'audio/mp4'), 413); // телефон видит причину, а не обрыв

  assert.strictEqual(await up('voice', Buffer.from('ogg'), 'audio/webm;codecs=opus', '&dur=7.4'), 204);
  const voice = await next(w, 'chat');
  assert.deepStrictEqual(voice.media, { kind: 'voice', dur: 7 });
  assert.strictEqual((await fetch(`${base}/media?room=pub&id=w&msg=${voice.id}`)).headers.get('content-type'), 'audio/webm');
  // Ответ на голосовое цитирует «🎤 Голосовое»; фото нельзя «изменить»; удалённое фото больше не отдаётся.
  assert.strictEqual(await act('chat', { text: 'смешно', reply: voice.id }, 'w'), 204);
  assert.strictEqual((await next(w, 'chat')).reply.text, '🎤 Голосовое');
  assert.strictEqual(await act('edit', { msg: photo.id, text: 'x' }), 400);
  assert.strictEqual(await act('delete', { msg: photo.id }), 204);
  assert.strictEqual((await fetch(`${base}/media?room=pub&id=w&msg=${photo.id}`)).status, 404);
});

test('поиск фильмов идёт через сервер к archive.org', async (t) => {
  const realFetch = globalThis.fetch;
  const asked = [];
  let archiveDown = false;
  // Подменяем только запросы сервера к archive.org; запросы теста к нашему серверу идут как обычно.
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://archive.org')) return realFetch(url, opts);
    asked.push({ url: new URL(url), headers: opts?.headers });
    if (archiveDown) return new Response('', { status: 503 });
    if (String(url).includes('/download/slow/')) return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([0])); } }), { status: 200 }); // фильм, который качается вечно
    if (String(url).includes('/download/end/')) return new Response('', { status: 416, headers: { 'content-range': 'bytes */10' } });
    if (String(url).includes('/download/')) {
      return new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/10', 'content-length': '3', 'content-type': 'text/html' } });
    }
    if (String(url).includes('/metadata/film-2')) {
      return Response.json({ files: [{ name: 'old.mp4', format: '512Kb MPEG4' }, { name: 'new.mp4', format: 'MPEG4' }] });
    }
    if (String(url).includes('/advancedsearch.php')) {
      return Response.json({ response: { docs: [{ identifier: 'film-1', title: 'Nosferatu', year: 1922 }, { identifier: 'film-2', title: 'Без года' }] } });
    }
    return Response.json({ files: [
      { name: 'a.ogv', format: 'Ogg Video', height: '300' }, // iPhone не играет
      { name: 'a.mkv', format: 'h.264 MPEG4', height: '1080' }, // iPhone не играет
      { name: 'hd.mp4', format: 'h.264', height: '1080', size: '1863000000' },
      { name: 'part_1.mp4', format: 'h.264', height: '480', size: '263000000' }, // часть фильма, меньше целого
      { name: 'dir/sd 1.mp4', format: 'h.264', height: '480', size: '598000000' },
      { name: 'sd_512kb.mp4', format: '512Kb MPEG4', height: '480', size: '700000000' }, // хуже формат при том же разрешении
      { name: 'clip.mov', format: 'QuickTime', height: '360', size: '5000000' },
      { name: 'low_512kb.mp4', format: '512Kb MPEG4', height: '240', size: '407000000' },
    ] });
  };
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  const get = (path, headers) => realFetch(`http://localhost:${server.address().port}${path}`, { headers });

  const found = await get('/search?q=' + encodeURIComponent('Носферату!'));
  assert.strictEqual(found.status, 200);
  assert.deepStrictEqual(await found.json(), [
    { id: 'film-1', title: 'Nosferatu', year: '1922' },
    { id: 'film-2', title: 'Без года', year: '' },
  ]);
  assert.strictEqual(asked[0].url.searchParams.get('q'), 'title:(Носферату*) AND collection:feature_films AND mediatype:movies');

  // Варианты качества: по одному файлу на разрешение, только форматы для iPhone; по умолчанию надёжный и не выше 720p.
  assert.deepStrictEqual(await (await get('/movie?id=film-1')).json(), {
    pick: 1,
    options: [
      { url: '/video?id=film-1&file=hd.mp4', label: '1080p · 1,9 ГБ' },
      { url: '/video?id=film-1&file=dir%2Fsd+1.mp4', label: '480p · 598 МБ' },
      { url: '/video?id=film-1&file=clip.mov', label: '360p · 5 МБ' },
      { url: '/video?id=film-1&file=low_512kb.mp4', label: '240p · 407 МБ' },
    ],
  });
  // Без разрешения и размера: обычный MPEG4 лучше «512Kb», подпись — формат.
  assert.deepStrictEqual(await (await get('/movie?id=film-2')).json(), {
    pick: 0,
    options: [{ url: '/video?id=film-2&file=new.mp4', label: 'MPEG4' }],
  });

  // /video отдаёт файл archive.org частями и пересылает Range.
  const video = await get('/video?id=film-1&file=dir%2Ffilm+1.ia.mp4', { range: 'bytes=0-2' });
  assert.strictEqual(video.status, 206);
  assert.strictEqual(await video.text(), 'abc');
  assert.strictEqual(video.headers.get('content-range'), 'bytes 0-2/10');
  assert.strictEqual(video.headers.get('content-type'), 'video/mp4'); // чужой тип не пропускаем
  const last = asked.at(-1);
  assert.strictEqual(last.url.href, 'https://archive.org/download/film-1/dir/film%201.ia.mp4');
  assert.deepStrictEqual(last.headers, { 'accept-encoding': 'identity', range: 'bytes=0-2' });
  assert.strictEqual((await get('/video?id=film-1&file=clip.mov')).headers.get('content-type'), 'video/quicktime');

  // Перемотка за конец: 416 отдаём плееру как есть, а не 502.
  const end = await get('/video?id=end&file=x.mp4', { range: 'bytes=99-' });
  assert.strictEqual(end.status, 416);
  assert.strictEqual(end.headers.get('content-range'), 'bytes */10');

  // Не больше 20 потоков одновременно; закрытый поток освобождает место.
  const open = [];
  for (let i = 0; i < 20; i++) {
    const ctrl = new AbortController();
    const r = await realFetch(`http://localhost:${server.address().port}/video?id=slow&file=x.mp4`, { signal: ctrl.signal });
    assert.strictEqual(r.status, 200);
    open.push(ctrl);
  }
  assert.strictEqual((await get('/video?id=film-1&file=x.mp4')).status, 503);
  open.pop().abort();
  await new Promise((ok) => setTimeout(ok, 100)); // сервер замечает закрытие соединения
  assert.strictEqual((await get('/video?id=film-1&file=x.mp4')).status, 206);
  open.forEach((c) => c.abort());

  // Только файлы .mp4 внутри archive.org/download/<id>/: без выхода наверх и без чужих адресов.
  for (const bad of ['/video?id=film-1&file=..%2Fx.mp4', '/video?id=film-1&file=a%2F..%2Fb.mp4', '/video?id=film-1&file=x.exe', '/video?id=film-1&file=x.mkv', '/video?id=film-1&file=x.ogv',
    '/video?id=..&file=x.mp4', '/video?id=film-1&file=%2Fetc.mp4', '/video?id=film-1']) {
    assert.strictEqual((await get(bad)).status, 400, bad);
  }

  assert.strictEqual((await get('/search?q=' + encodeURIComponent('!!!'))).status, 400);
  assert.strictEqual((await get('/search?q=' + 'a'.repeat(101))).status, 400);
  assert.strictEqual((await get('/movie?id=' + encodeURIComponent('../x'))).status, 400);

  archiveDown = true;
  assert.strictEqual((await get('/search?q=nosferatu')).status, 502);
  assert.strictEqual((await get('/movie?id=film-1')).status, 502);
  assert.strictEqual((await get('/video?id=film-1&file=x.mp4')).status, 502);
});

test('защита: сервер не падает, комнаты живут после ухода, лимиты на файлы', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;
  const join = async (q, signal) => reader(await fetch(`${base}/events?${new URLSearchParams(q)}`, { signal }));
  const next = async (read, type) => { for (;;) { const m = await read(); if (m.type === type) return m; } };

  // Запросы, которые раньше роняли весь сервер.
  const raw = await new Promise((done) => {
    const sock = require('node:net').connect(server.address().port, 'localhost', () => sock.end('GET //[ HTTP/1.1\r\nHost: x\r\n\r\n'));
    let out = '';
    sock.on('data', (d) => { out += d; });
    sock.on('close', () => done(out));
  });
  assert.match(raw, /^HTTP\/1\.1 400/);
  const ctrl = new AbortController();
  const a = await join({ room: 'safe', id: 'a', mode: 'public' }, ctrl.signal);
  await a();
  for (const kind of ['__proto__', 'constructor', 'toString']) {
    const r = await fetch(`${base}/upload?room=safe&id=a&kind=${kind}`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: 'x' });
    assert.strictEqual(r.status, 415);
  }
  assert.strictEqual((await fetch(`${base}/favicon.ico`)).status, 404);
  assert.strictEqual((await fetch(`${base}/`)).headers.get('content-security-policy')?.includes("frame-ancestors 'none'"), true);

  // Файл больше 2 МБ отбрасывается сразу по заголовку, не читая тело.
  const big = await fetch(`${base}/upload?room=safe&id=a&kind=photo`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: Buffer.alloc(3 * 1024 * 1024) });
  assert.strictEqual(big.status, 413);
  // Не участник не может даже начать загрузку.
  const stranger = await fetch(`${base}/upload?room=safe&id=zz&kind=photo`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: Buffer.from([0xff, 0xd8]) });
  assert.strictEqual(stranger.status, 400);

  // В комнате не больше 20 МБ файлов: у самых старых файл пропадает, новые хранятся.
  const photo = Buffer.alloc(2 * 1024 * 1024 - 10, 1);
  photo[0] = 0xff;
  photo[1] = 0xd8;
  for (let i = 0; i < 11; i++) {
    const r = await fetch(`${base}/upload?room=safe&id=a&kind=photo`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: photo });
    assert.strictEqual(r.status, 204);
  }
  assert.strictEqual((await fetch(`${base}/media?room=safe&id=a&msg=1`)).status, 404);
  assert.strictEqual((await fetch(`${base}/media?room=safe&id=a&msg=11`)).status, 200);
  // Неверный ответ (на несуществующее) не оставляет «занятые» байты.
  assert.strictEqual((await fetch(`${base}/upload?room=safe&id=a&kind=photo&reply=999`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: photo })).status, 400);

  // Все вышли — комната ещё живёт: тот же номер поколения, история и вид «открытая» на месте.
  await a(); // первое сообщение истории/новые
  const before = (await fetch(`${base}/rooms`).then((r) => r.json())).length;
  ctrl.abort();
  await new Promise((ok) => setTimeout(ok, 100));
  assert.strictEqual((await fetch(`${base}/rooms`).then((r) => r.json())).length, before - 1); // в списке только комнаты, где кто-то есть
  const back = await join({ room: 'safe', id: 'a' }); // переподключение без mode
  const raw2 = await (async () => { for (;;) { const m = await back(); if (m.type === 'viewers') return m; } })();
  assert.strictEqual(raw2.mode, 'public');
  const first = await next(back, 'chat');
  assert.strictEqual(first.id, 1);
  assert.strictEqual(first.media.gone, true); // файл вытеснен, сообщение осталось

  // Спам: больше ~30 действий подряд с одного соединения — 429.
  const codes = [];
  for (let i = 0; i < 40; i++) codes.push((await fetch(`${base}/typing?room=safe&id=a`, { method: 'POST' })).status);
  assert.ok(codes.includes(429), codes.join(','));
});


test('где посмотреть законно: ссылки на сервисы из Wikidata', async (t) => {
  const realFetch = globalThis.fetch;
  const asked = [];
  const claim = (property, value, rank = 'normal') => ({ rank, mainsnak: { property, datatype: 'external-id', datavalue: { value } } });
  const fmt = (url, rank = 'normal') => [{ rank, mainsnak: { datavalue: { value: url } } }];
  const props = {
    P1874: { labels: { en: { value: 'Netflix ID' } }, claims: { P1630: [...fmt('https://www.netflix.com/gb/title/$1'), ...fmt('https://www.netflix.com/title/$1', 'preferred')] } },
    P14727: { labels: { en: { value: 'Okko movie ID' } }, claims: { P1630: fmt('https://okko.tv/movie/$1') } },
    P9586: { labels: { en: { value: 'Apple TV movie ID' } }, claims: { P1630: fmt('https://tv.apple.com/movie/$1') } },
    P9751: { labels: { en: { value: 'Apple TV show ID' } }, claims: { P1630: fmt('https://tv.apple.com/show/$1') } },
    P345: { labels: { en: { value: 'IMDb ID' } }, claims: { P1630: fmt('https://www.imdb.com/title/$1/') } }, // не сервис для просмотра
    P3418: { labels: { en: { value: 'Google Play Store app ID' } }, claims: { P1630: fmt('https://play.google.com/store/apps/details?id=$1') } }, // приложение, не фильм
    P2603: { labels: { en: { value: 'Kinopoisk film ID' } }, claims: { P1630: fmt('javascript:alert($1)') } }, // не https — ссылки не будет
  };
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://www.wikidata.org')) return realFetch(url, opts);
    const u = new URL(url);
    asked.push({ u, ua: opts?.headers?.['user-agent'] });
    if (u.searchParams.get('action') === 'wbsearchentities') {
      return Response.json({ search: [{ id: 'Q1', label: 'Matrix', description: 'фильм 1999 года' }, { id: 'Q2', label: 'Матрица (математика)' }] });
    }
    const ids = u.searchParams.get('ids').split('|');
    if (ids[0].startsWith('P')) return Response.json({ entities: Object.fromEntries(ids.map((p) => [p, props[p] || { missing: '' }])) });
    return Response.json({ entities: {
      Q1: { labels: { ru: { value: 'Матрица' } }, claims: {
        P1874: [claim('P1874', '20557937')],
        P14727: [claim('P14727', 'matritsa/sezon 1')],
        P9586: [claim('P9586', 'umc.1')], P9751: [claim('P9751', 'umc.2')],
        P345: [claim('P345', 'tt0133093')], P2603: [claim('P2603', '301')], P3418: [claim('P3418', 'com.matrix')],
        P577: [{ rank: 'normal', mainsnak: { datavalue: { value: { time: '+1999-03-31T00:00:00Z' } } } }],
      } },
      Q2: { labels: { ru: { value: 'Матрица' } }, claims: { P345: [claim('P345', 'tt1')] } }, // не фильм: ссылок нет, в ответ не попадает
    } });
  };
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  const get = (q) => realFetch(`http://localhost:${server.address().port}/where?q=${encodeURIComponent(q)}`);

  const r = await get('Матрица');
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(await r.json(), [{
    title: 'Матрица',
    desc: 'фильм 1999 года',
    links: [
      { name: 'Netflix', url: 'https://www.netflix.com/title/20557937' }, // основной шаблон, а не британский
      { name: 'Okko', url: 'https://okko.tv/movie/matritsa/sezon%201' },
      { name: 'Apple TV', url: 'https://tv.apple.com/movie/umc.1' }, // movie и show — одна кнопка
    ],
  }]);
  assert.strictEqual(asked[0].u.searchParams.get('search'), 'Матрица');
  assert.ok(asked.every((a) => /\(https:\/\//.test(a.ua))); // с контактом в User-Agent у Wikidata лимит 200 запросов в минуту, без него ~10

  // Тот же запрос второй раз — из памяти, Wikidata не спрашиваем.
  asked.length = 0;
  assert.strictEqual((await (await get('матрица')).json()).length, 1);
  assert.strictEqual(asked.length, 0);

  // Поля Wikidata запомнены: второй поиск не спрашивает их снова.
  asked.length = 0;
  await (await get('Matrix')).json();
  assert.deepStrictEqual(asked.map((a) => a.u.searchParams.get('action')), ['wbsearchentities', 'wbgetentities']);

  assert.strictEqual((await get('')).status, 400);
});
