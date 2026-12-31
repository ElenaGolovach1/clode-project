const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const crypto = require('node:crypto');
const server = require('./server');
const accounts = require('./accounts'); // тот же экземпляр, что внутри сервера (sweep)

// Логины тестов превращаем в номера: один логин (в любом регистре) — всегда один номер.
const tel = (s) => '+7' + String([...s.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1e9, 7)).padStart(9, '0') + '0';
// Telegram: бот «настоящий» только для сервера, запросы к api.telegram.org подменены. tgSay — то, что бот ответил людям.
process.env.TELEGRAM_BOT_TOKEN = ' 123:TEST '; // с пробелами, как бывает при вставке с телефона
process.env.TELEGRAM_WEBHOOK_SECRET = 'test-secret';
process.env.PUBLIC_URL = 'https://hiki.test';
const tgSay = [];
const tgHooks = [];
const fetch0 = globalThis.fetch;
globalThis.fetch = (url, opts) => {
  const m = /^https:\/\/api\.telegram\.org\/bot123:TEST\/(\w+)$/.exec(String(url));
  if (!m) return fetch0(url, opts);
  const body = opts.body instanceof FormData ? Object.fromEntries(opts.body) : JSON.parse(opts.body);
  if (m[1] === 'getMe') return Promise.resolve(Response.json({ ok: true, result: { username: 'hiki_test_bot' } }));
  if (m[1] === 'setWebhook') tgHooks.push(body);
  if (['sendMessage', 'sendDocument'].includes(m[1])) tgSay.push(body);
  return Promise.resolve(Response.json({ ok: true, result: true }));
};
// Человек в Telegram: открыл ссылку бота и поделился номером. Возвращает токен, готовый для регистрации.
let tgUser = 1000;
async function tgVerify(base, phone, { id = ++tgUser, share = phone } = {}) {
  const post = (path, body, headers = {}) => fetch0(`${base}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const { token } = await (await post('tg/start', {})).json();
  const hook = (message) => post('tg/hook', { message: { from: { id }, chat: { id }, ...message } }, { 'x-telegram-bot-api-secret-token': 'test-secret' });
  await hook({ text: `/start ${token}` });
  await hook({ contact: { phone_number: share.slice(1), user_id: id } });
  await new Promise((ok) => setTimeout(ok, 20)); // бот отвечает после ответа Telegram'у
  return token;
}
// Вход для тестов с подставной базой — подписанная cookie, как в accounts.js: секрет выводится из ключа базы, метка — из хэша пароля.
const secret = crypto.createHmac('sha256', 'sb_secret_test').update('hiki-session').digest();
const sign = (v) => crypto.createHmac('sha256', secret).update(v).digest('base64url');
const session = (id, pass) => { const v = `${id}.${Date.now() + 864e5}.${sign(`pw:${pass}`).slice(0, 16)}`; return `hiki=${v}.${sign(v)}`; };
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
  assert.strictEqual((await post({ playing: true, time: 1, url: '/video?id=film-1&file=a.mp4' }, 'r1', 'a')).status, 400);

  // Фильм — только с нашего сайта, из любого вида адреса остаётся путь; чужой адрес увидел бы IP всех зрителей.
  for (const url of ['https://evil.example/x.mp4', '/video?id=../x&file=a.mp4', '/video?id=film-1&file=../a.mp4', '/video?id=film-1&file=a.exe', '/media?id=film-1&file=a.mp4', 5, '']) {
    assert.strictEqual((await post({ playing: true, time: 1, url })).status, 400, String(url));
  }
  assert.strictEqual((await post({ playing: true, time: 10, url: 'https://evil.example/video?id=film-1&file=a.mp4&x=1' })).status, 204);

  assert.strictEqual((await post({ playing: true, time: 1, url: 'javascript:alert(1)' })).status, 400);
  assert.strictEqual((await post({ playing: 'yes', time: 1 })).status, 400);
  assert.strictEqual((await post({ playing: true, time: 1 }, '../x')).status, 400);

  const c = reader(await fetch(`${base}/events?room=r1&id=c`));
  const s = await c();
  assert.strictEqual(s.url, '/video?id=film-1&file=a.mp4'); // новичок получает текущий фильм и место
  assert.strictEqual(s.playing, true);
  assert.ok(s.time >= 10 && s.time < 11);
  assert.deepStrictEqual(await c(), { type: 'viewers', n: 2, mode: 'private', title: '', members: [guest('b'), guest('c')] });

  // Русская буква разрезана между двумя кусками тела запроса.
  const url = '/video?id=film-1&file=фильм.mp4';
  const body = Buffer.from(JSON.stringify({ playing: false, time: 0, url }));
  const cut = body.indexOf(Buffer.from('ф')) + 1;
  const status = await new Promise((done, fail) => {
    const req = http.request(`${base}/state?room=r1&id=b`, { method: 'POST' }, (res) => done(res.statusCode));
    req.on('error', fail);
    req.write(body.subarray(0, cut));
    setTimeout(() => req.end(body.subarray(cut)), 50);
  });
  assert.strictEqual(status, 204);
  assert.strictEqual((await c()).url, `/video?${new URLSearchParams({ id: 'film-1', file: 'фильм.mp4' })}`);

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

  // По ссылке-приглашению входит сколько угодно человек; переподключение того же человека не считается новым.
  const d = reader(await fetch(`${base}/events?room=r1&id=d`));
  assert.strictEqual((await d()).type, 'state');
  assert.strictEqual((await d()).n, 3);
  const b2 = reader(await fetch(`${base}/events?room=r1&id=b`));
  assert.strictEqual((await b2()).type, 'state');
  const again = await b2();
  assert.strictEqual(again.n, 3); // b с двумя соединениями считается одним человеком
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
  assert.deepStrictEqual(await x(), { type: 'viewers', n: 1, mode: 'public', title: 'Ужасы', members: [{ pid: pid('x'), name: 'Аня' }], owner: pid('x'), me: pid('x') });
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
    if (String(url).includes('/download/film-1/film-1.asr.srt')) return new Response('\uFEFF1\r\n00:00:01,000 --> 00:00:02,5\r\nПривет\r\n\r\n2\r\n00:00:45,77 --> 00:00:52,18\r\nЕщё\r\n');
    if (String(url).includes('/download/')) {
      return new Response('abc', { status: 206, headers: { 'content-range': 'bytes 0-2/10', 'content-length': '3', 'content-type': 'text/html' } });
    }
    if (String(url).includes('/services/img/film-1')) return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { 'content-type': 'image/jpeg' } });
    if (String(url).includes('/services/img/')) return new Response('<script>alert(1)</script>', { headers: { 'content-type': 'text/html' } });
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
      { name: 'film-1.asr.srt', size: '1000' },
      { name: 'huge.srt', size: '900000' }, // слишком большой: не предлагаем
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

  // Обложка фильма идёт через наш сервер; не картинку (например, HTML) не пропускаем.
  const cover = await get('/poster?id=film-1');
  assert.strictEqual(cover.status, 200);
  assert.strictEqual(cover.headers.get('content-type'), 'image/jpeg');
  assert.deepStrictEqual(Buffer.from(await cover.arrayBuffer()), Buffer.from([0xff, 0xd8, 0xff]));
  assert.strictEqual(asked.at(-1).url.href, 'https://archive.org/services/img/film-1');
  assert.strictEqual((await get('/poster?id=html-trap')).status, 404);
  assert.strictEqual((await get('/poster?id=..%2Fsecret')).status, 400);

  // Варианты качества: по одному файлу на разрешение, только форматы для iPhone; по умолчанию надёжный и не выше 720p.
  assert.deepStrictEqual(await (await get('/movie?id=film-1')).json(), {
    pick: 1,
    options: [
      { url: '/video?id=film-1&file=hd.mp4', label: '1080p · 1,9 ГБ' },
      { url: '/video?id=film-1&file=dir%2Fsd+1.mp4', label: '480p · 598 МБ' },
      { url: '/video?id=film-1&file=clip.mov', label: '360p · 5 МБ' },
      { url: '/video?id=film-1&file=low_512kb.mp4', label: '240p · 407 МБ' },
    ],
    subs: [{ url: '/sub?id=film-1&file=film-1.asr.srt', label: 'English (авто)' }],
  });
  // Без разрешения и размера: обычный MPEG4 лучше «512Kb», подпись — формат.
  assert.deepStrictEqual(await (await get('/movie?id=film-2')).json(), {
    pick: 0,
    options: [{ url: '/video?id=film-2&file=new.mp4', label: 'MPEG4' }],
    subs: [],
  });

  // Субтитры: .srt превращается в WebVTT (запятая в времени → точка, без BOM); посторонние файлы и пути не пускаем.
  const sub = await get('/sub?id=film-1&file=film-1.asr.srt');
  assert.strictEqual(sub.status, 200);
  assert.match(sub.headers.get('content-type'), /^text\/vtt/);
  assert.strictEqual(await sub.text(), 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:02.500\nПривет\n\n2\n00:00:45.770 --> 00:00:52.180\nЕщё\n');
  assert.strictEqual((await get('/sub?id=film-1&file=clip.mov')).status, 400);
  assert.strictEqual((await get('/sub?id=film-1&file=..%2Fx.srt')).status, 400);
  assert.strictEqual((await get('/sub?id=..%2Fx&file=a.srt')).status, 400);
  await get('/search?n=12&q=nosferatu');
  assert.strictEqual(asked.at(-1).url.searchParams.get('rows'), '12');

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

  // Не больше 6 потоков с одного адреса и 20 на всех; закрытый поток освобождает место.
  const open = [];
  const keep = [];
  const slow = async (ip) => {
    const ctrl = new AbortController();
    const r = await realFetch(`http://localhost:${server.address().port}/video?id=slow&file=x.mp4`, { signal: ctrl.signal, headers: { 'cf-connecting-ip': ip } });
    open.push(ctrl);
    keep.push(r); // ответ не должен собраться сборщиком мусора: иначе соединение закроется само
    return r.status;
  };
  for (let i = 0; i < 6; i++) assert.strictEqual(await slow('10.0.0.1'), 200);
  assert.strictEqual(await slow('10.0.0.1'), 503);
  open.pop().abort();
  for (let i = 0; i < 14; i++) assert.strictEqual(await slow(`10.0.1.${i}`), 200);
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
  // Мусор вместо данных: ответ 400, а не вечно висящий запрос.
  for (const body of ['null', '{"password":{"toString":1,"valueOf":1}}']) {
    const r = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(3000) });
    assert.strictEqual(r.status, 400, body);
  }
  const ctrl = new AbortController();
  const a = await join({ room: 'safe', id: 'a', mode: 'public' }, ctrl.signal);
  await a();
  for (const kind of ['__proto__', 'constructor', 'toString']) {
    const r = await fetch(`${base}/upload?room=safe&id=a&kind=${kind}`, { method: 'POST', headers: { 'content-type': 'image/jpeg' }, body: 'x' });
    assert.strictEqual(r.status, 415);
  }
  const missing = await fetch(`${base}/favicon.ico`);
  assert.strictEqual(missing.status, 404);
  assert.match(await missing.text(), /Такой страницы нет/); // понятная страница, а не пустой ответ
  // Иконки, превью ссылки и robots: всё, на что ссылаются страница и manifest, реально отдаётся.
  const page = await (await fetch(`${base}/`)).text();
  const manifest = await (await fetch(`${base}/manifest.json`)).json();
  const linked = [...page.matchAll(/(?:href|src|content)="(?:https:\/\/clode-project\.onrender\.com)?(\/[\w.-]+\.(?:svg|png|jpg|json))"/g)].map((m) => m[1]);
  assert.match((await fetch(`${base}/sw.js`)).headers.get('content-type'), /javascript/); // иначе браузер не зарегистрирует service worker
  for (const f of new Set([...linked, ...manifest.icons.map((i) => i.src), '/robots.txt'])) {
    const r = await fetch(base + f);
    assert.strictEqual(r.status, 200, f);
    assert.ok((await r.arrayBuffer()).byteLength > 0, f);
  }
  // Приложение для Android: имя пакета на сайте и в сборке одно и то же, иначе появится адресная строка.
  const links = await fetch(`${base}/.well-known/assetlinks.json`);
  assert.match(links.headers.get('content-type'), /^application\/json/);
  const [{ target }] = await links.json();
  assert.match(target.sha256_cert_fingerprints[0], /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  assert.ok(fs.readFileSync(`${__dirname}/android/build.gradle`, 'utf8').includes(`applicationId '${target.package_name}'`));
  assert.match(fs.readFileSync(`${__dirname}/android/src/main/AndroidManifest.xml`, 'utf8'), /<activity\s+android:name="[\w.]+\.ManageDataLauncherActivity"/); // без него приложение падает при запуске
  assert.ok(linked.includes('/og.jpg') && linked.includes('/apple-touch-icon.png'));
  assert.strictEqual((await fetch(`${base}/og.jpg`)).headers.get('cache-control'), 'public, max-age=604800');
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


test('анимированные эмодзи Noto через сервер и «взрыв» у собеседника', async (t) => {
  const realFetch = globalThis.fetch;
  const asked = [];
  let down = true;
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith('https://fonts.gstatic.com')) return realFetch(url, opts);
    const code = String(url).split('/').at(-2);
    asked.push(code);
    if (code === '1f4a5' && down) return new Response('', { status: 503 });
    if (code === '2764' || code === '1f4a5') return Response.json({ v: '5.7.4', nm: code });
    return new Response('', { status: 404 }); // 2764_fe0f и смайлики без анимации
  };
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;
  const get = (code) => realFetch(`${base}/emoji/${code}.json`);

  const heart = await get('2764_fe0f');
  assert.strictEqual(heart.status, 200);
  assert.deepStrictEqual(await heart.json(), { v: '5.7.4', nm: '2764' }); // нашли без fe0f
  assert.deepStrictEqual(asked, ['2764_fe0f', '2764']);
  assert.strictEqual((await get('2764_fe0f')).status, 200);
  assert.strictEqual(asked.length, 2); // второй раз из памяти

  assert.strictEqual((await get('1f600')).status, 404); // анимации нет — телефон покажет обычный смайлик
  await get('1f600');
  assert.strictEqual(asked.filter((c) => c === '1f600').length, 1); // и это тоже запомнено

  assert.strictEqual((await get('1f4a5')).status, 502); // Google не ответил
  down = false;
  assert.strictEqual((await get('1f4a5')).status, 200); // сбой не запомнен, со второго раза получилось
  assert.strictEqual((await get('..%2Fsecret')).status, 400);
  assert.strictEqual((await get('1f600_<b>')).status, 400);

  // «Взрыв»: нажал на крупный смайлик — второй получает событие; на несуществующее сообщение — 400.
  const a = reader(await realFetch(`${base}/events?room=boom&id=a`));
  const b = reader(await realFetch(`${base}/events?room=boom&id=b`));
  const act = (path, body) => realFetch(`${base}/${path}?room=boom&id=a`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.status);
  assert.strictEqual(await act('chat', { text: '🔥' }), 204);
  assert.strictEqual(await act('burst', { msg: 1 }), 204);
  assert.strictEqual(await act('burst', { msg: 99 }), 400);
  for (let m = await b(); ; m = await b()) if (m.type === 'burst') { assert.deepStrictEqual(m, { type: 'burst', msg: 1 }); break; }
  void a;
});

test('Telegram-бот: номер подтверждается только своим контактом, ссылка одноразовая, один номер — один аккаунт', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${server.address().port}`;
  const post = (path, body, headers = {}) => fetch0(`${base}/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.5.5.5', ...headers }, body: JSON.stringify(body) });
  const status = async (token) => (await post('tg/status', { token })).json();
  assert.strictEqual((await fetch0(`${base}/api/tg/status?token=x`)).status, 404); // токен больше не ходит в адресе

  const start = await (await post('tg/start', {})).json();
  assert.match(start.link, /^https:\/\/t\.me\/hiki_test_bot\?start=[\w-]{20,}$/);
  assert.deepStrictEqual(tgHooks.at(-1), { url: 'https://hiki.test/api/tg/hook', secret_token: 'test-secret', allowed_updates: ['message'] });
  assert.deepStrictEqual(await status(start.token), { state: 'wait' });
  assert.deepStrictEqual(await status('nope'), { state: 'expired' });

  // Без секрета Telegram вебхук не принимает.
  const fake = await post('tg/hook', { message: { from: { id: 1 }, chat: { id: 1 }, text: `/start ${start.token}` } });
  assert.strictEqual(fake.status, 403);
  // Секрет той же длины, но с не-ASCII символом: раньше это роняло сравнение (500), теперь просто отказ.
  const accent = await post('tg/hook', {}, { 'x-telegram-bot-api-secret-token': 'test-secrét' });
  assert.strictEqual(accent.status, 403);
  const hook = (message, id = 7) => post('tg/hook', { message: { from: { id }, chat: { id }, ...message } }, { 'x-telegram-bot-api-secret-token': 'test-secret' });
  const wait = () => new Promise((ok) => setTimeout(ok, 30));

  // /id: по этому номеру бот знает, кому из людей отправлять жалобы (TELEGRAM_ADMIN_ID).
  await hook({ text: '/id' }, 70707);
  await wait();
  assert.match(tgSay.at(-1).text, /\b70707\b/);
  assert.doesNotMatch(tgSay.at(-1).text, /[Жж]алобы/);
  process.env.TELEGRAM_ADMIN_ID = ' 70707 '; // с пробелами, как бывает при копировании
  await hook({ text: '/id' }, 70707);
  await wait();
  delete process.env.TELEGRAM_ADMIN_ID;
  assert.match(tgSay.at(-1).text, /Жалобы .* приходят сюда/); // владелец видит, что всё настроил верно

  tgSay.length = 0;
  assert.strictEqual((await hook({ text: `/start ${start.token}` })).status, 200);
  await wait();
  assert.strictEqual(tgSay[0].reply_markup.keyboard[0][0].request_contact, true); // просит поделиться номером
  assert.match(tgSay[0].text, /HiKi.*кто-то другой/); // предупреждает, если ссылку прислали со стороны
  // Тот же токен у второго человека: ссылка уже занята, номер второго к этому токену не привяжется.
  await hook({ text: `/start ${start.token}` }, 8);
  await wait();
  assert.match(tgSay.at(-1).text, /уже использована/);
  await hook({ contact: { phone_number: '79990001122', user_id: 8 } }, 8);
  await wait();
  assert.deepStrictEqual(await status(start.token), { state: 'wait' });
  // Чужой контакт (не свой номер) не принимается.
  await hook({ contact: { phone_number: '79995556677', user_id: 999 } });
  await wait();
  assert.deepStrictEqual(await status(start.token), { state: 'wait' });
  assert.match(tgSay.at(-1).text, /своим номером/);
  await hook({ contact: { phone_number: '7 999 555-66-77', user_id: 7 } });
  await wait();
  assert.deepStrictEqual(await status(start.token), { state: 'ok', phone: '+79995556677', taken: false });

  assert.strictEqual((await post('register', { tg: 'nope', password: 'long-password' })).status, 400); // номер не подтверждён
  assert.strictEqual((await post('register', { tg: start.token, password: 'short' })).status, 400);
  const ok = await post('register', { tg: start.token, password: 'long-password', name: 'Тест', nick: 'test_t' });
  assert.strictEqual(ok.status, 200);
  assert.strictEqual('login' in (await ok.json()).user, false); // телефон наружу не отдаётся
  assert.deepStrictEqual(await status(start.token), { state: 'expired' }); // токен одноразовый

  // Тот же номер второй раз: сразу видно, что занят, и аккаунт не создаётся.
  const again = await tgVerify(base, '+79995556677');
  assert.deepStrictEqual(await status(again), { state: 'ok', phone: '+79995556677', taken: true });
  assert.strictEqual((await post('register', { tg: again, password: 'long-password', nick: 'test_u' })).status, 409);
  // Вход — по номеру в любой записи.
  assert.strictEqual((await post('login', { login: '8 (999) 555-66-77', password: 'long-password' })).status, 401); // 8… — не международный формат
  assert.strictEqual((await post('login', { login: '+7 (999) 555-66-77', password: 'long-password' })).status, 200);
});

test('аккаунты: регистрация, вход, фото в комнате и в чате', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;
  const api = (path, body, cookie = '', method = 'POST') => fetch(`${base}/api/${path}`, {
    method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body),
  });
  const cookieOf = (r) => /^hiki=[^;]*/.exec(r.headers.get('set-cookie'))[0];

  assert.strictEqual((await api('register', { tg: 'a b', password: '12345678' })).status, 400);
  assert.strictEqual((await api('register', { tg: await tgVerify(base, tel('anya')), password: 'short' })).status, 400);
  const reg = await api('register', { tg: await tgVerify(base, tel('Anya')), password: 'secret-pass', name: 'Аня', nick: 'Anya_A' });
  assert.strictEqual(reg.status, 200);
  assert.match(reg.headers.get('set-cookie'), /HttpOnly; SameSite=Lax/);
  let me = cookieOf(reg);
  const { user, code } = await reg.json();
  assert.deepStrictEqual({ ...user, id: 'x' }, { id: 'x', name: 'Аня', avatar_v: 0, nick: 'anya_a', has_code: true, ava: '' });
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}(-[A-HJ-NP-Z2-9]{4}){3}$/); // код восстановления показывается один раз
  const taken = await api('register', { tg: await tgVerify(base, tel('anya')), password: 'other-pass', nick: 'anya_b' });
  assert.strictEqual(taken.status, 409);
  assert.strictEqual((await taken.json()).error, 'Этот номер уже зарегистрирован. Войдите.');
  // Один номер — один аккаунт: второй раз тот же номер не зарегистрировать.
  const again = await api('register', { tg: await tgVerify(base, tel('anya')), password: 'other-pass', nick: 'anya_c' });
  assert.strictEqual(again.status, 409);
  assert.strictEqual((await api('register', { login: 'letters', password: 'long-password' })).status, 400); // по логину больше не регистрируют

  // Ник обязателен и уникален (регистр не важен); телефон тут ни при чём, токен Telegram при занятом нике остаётся живым.
  const nt = await tgVerify(base, tel('nora'));
  for (const bad of [undefined, '', 'ab', 'Привет', 'a'.repeat(21), 'with space']) {
    const r = await api('register', { tg: nt, password: 'secret-pass', nick: bad });
    assert.strictEqual(r.status, 400, String(bad));
    assert.match((await r.json()).error, /ник/i);
  }
  const rsv = await api('register', { tg: nt, password: 'secret-pass', nick: 'Admin' });
  assert.strictEqual(rsv.status, 400);
  assert.match((await rsv.json()).error, /нельзя/);
  const dup = await api('register', { tg: nt, password: 'secret-pass', nick: '@ANYA_A' });
  assert.strictEqual(dup.status, 409);
  assert.strictEqual((await dup.json()).error, 'Этот ник занят');
  const nora = await api('register', { tg: nt, password: 'secret-pass', nick: 'nora_n' });
  assert.strictEqual(nora.status, 200);
  assert.strictEqual((await nora.json()).user.nick, 'nora_n');
  assert.strictEqual((await (await fetch(`${base}/api/me`, { headers: { cookie: cookieOf(nora) } })).json()).user.nick, 'nora_n');

  // Забыл пароль: код + новый пароль; код одноразовый, взамен новый.
  assert.strictEqual((await api('reset', { login: tel('anya'), code: 'AAAA-BBBB-CCCC-DDDD', password: 'new-secret' })).status, 401);
  assert.strictEqual((await api('reset', { login: tel('anya'), code, password: 'short' })).status, 400);
  const reset = await api('reset', { login: tel('anya'), code: code.toLowerCase().replaceAll('-', ' '), password: 'new-secret' });
  assert.strictEqual(reset.status, 200);
  const code2 = (await reset.json()).code;
  // Новый пароль отменяет вход на всех устройствах: украденная cookie больше не работает, у сменившего пароль — новая.
  const whoami = async (cookie) => (await (await fetch(`${base}/api/me`, { headers: { cookie } })).json()).user;
  assert.strictEqual(await whoami(me), null);
  assert.strictEqual((await fetch(`${base}/api/friends`, { headers: { cookie: me } })).status, 401);
  me = cookieOf(reset);
  assert.strictEqual((await whoami(me)).id, user.id);
  assert.notStrictEqual(code2, code);
  assert.strictEqual((await api('reset', { login: tel('anya'), code, password: 'new-secret-2' })).status, 401); // старый код сгорел
  assert.strictEqual((await api('login', { login: tel('anya'), password: 'secret-pass' })).status, 401); // старый пароль тоже
  assert.strictEqual((await api('login', { login: tel('anya'), password: 'new-secret' })).status, 200);
  assert.strictEqual((await api('code', { password: 'wrong-pass' }, me)).status, 401); // новый код — только с паролем
  const code3 = (await (await api('code', { password: 'new-secret' }, me)).json()).code;
  assert.strictEqual((await api('reset', { login: tel('anya'), code: code2, password: 'secret-pass' })).status, 401);
  const reset2 = await api('reset', { login: tel('anya'), code: code3, password: 'secret-pass' });
  assert.strictEqual(reset2.status, 200);
  me = cookieOf(reset2);
  assert.strictEqual((await fetch(`${base}/api/register`, { method: 'POST', body: '{}' })).status, 415); // не JSON — не принимаем

  assert.strictEqual((await (await fetch(`${base}/api/me`, { headers: { cookie: me } })).json()).user.name, 'Аня');
  const forged = me.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
  assert.strictEqual((await (await fetch(`${base}/api/me`, { headers: { cookie: forged } })).json()).user, null);

  assert.strictEqual((await api('login', { login: tel('anya'), password: 'wrong-pass' })).status, 401);
  assert.strictEqual((await api('login', { login: tel('nobody'), password: 'wrong-pass' })).status, 401);
  assert.strictEqual((await api('login', { login: tel('ANYA'), password: 'secret-pass' })).status, 200);
  // Логин — ник (любой регистр, можно с @); неверный ник — та же ошибка, что и неверный пароль.
  const byNick = (login, password) => fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '203.0.113.9' }, body: JSON.stringify({ login, password }) }); // свой адрес: лимит по адресу общий с тестами выше
  for (const nick of ['nora_n', 'NORA_N', '@Nora_N']) assert.strictEqual((await byNick(nick, 'secret-pass')).status, 200, nick);
  const badNick = await byNick('nobody_n', 'secret-pass');
  assert.strictEqual(badNick.status, 401);
  assert.strictEqual((await badNick.json()).error, 'Неверный ник или пароль');
  assert.strictEqual((await byNick('nora_n', 'wrong-pass')).status, 401);

  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const ava = (body, cookie = me, type = 'image/jpeg') => fetch(`${base}/api/avatar`, { method: 'POST', headers: { 'content-type': type, cookie }, body });
  assert.strictEqual((await ava(jpeg, '')).status, 401);
  assert.strictEqual((await ava(Buffer.from('<svg/>'))).status, 400);
  assert.strictEqual((await ava(Buffer.alloc(200 * 1024, 0xff))).status, 413);
  const up = await (await ava(jpeg)).json();
  assert.strictEqual(up.user.ava, `/avatar/${user.id}.jpg?v=1`);
  const pic = await fetch(base + up.user.ava);
  assert.strictEqual(pic.headers.get('content-type'), 'image/jpeg');
  assert.deepStrictEqual(Buffer.from(await pic.arrayBuffer()), jpeg);

  // Когда аккаунты в базе, без входа в комнату не пустит.
  const accounts = require('./accounts');
  accounts.required = true;
  assert.strictEqual((await fetch(`${base}/events?room=acc&id=z`)).status, 401);
  accounts.required = false;

  // В комнате имя и фото берутся из аккаунта, а не из того, что прислал браузер.
  const a = reader(await fetch(`${base}/events?room=acc&id=a&name=Самозванец`, { headers: { cookie: me } }));
  assert.deepStrictEqual((await a()).members, [{ pid: pid('a'), name: 'Аня', ava: up.user.ava }]);
  // Чужой, узнавший секретный id, без cookie этого аккаунта писать в комнату не может.
  assert.strictEqual((await fetch(`${base}/chat?room=acc&id=a`, { method: 'POST', body: JSON.stringify({ text: 'подделка' }) })).status, 400);
  await fetch(`${base}/chat?room=acc&id=a`, { method: 'POST', headers: { cookie: me }, body: JSON.stringify({ text: 'привет' }) });
  for (let m = await a(); ; m = await a()) if (m.type === 'chat') { assert.strictEqual(m.ava, up.user.ava); break; }

  assert.strictEqual((await (await api('profile', { name: 'Анна' }, me)).json()).user.name, 'Анна');
  assert.strictEqual((await api('profile', { name: 'x' })).status, 401);
  assert.match((await api('logout', {}, me)).headers.get('set-cookie'), /^hiki=; .*Max-Age=0/);

  // Подбор пароля: счёт на аккаунт, как ни пиши логин и с какого адреса ни приходи.
  const guess = async (i, password) => (await fetch(`${base}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': `10.5.0.${i}` }, body: JSON.stringify({ login: [tel('anya'), 'anya_a', '@Anya_A'][i % 3], password }),
  })).status;
  for (let i = 0; i < 10; i++) await guess(i, 'wrong-pass');
  for (let i = 10; i < 13; i++) assert.strictEqual(await guess(i, 'secret-pass'), 429);

  // Удалить аккаунт можно только с паролем: одной украденной cookie мало.
  assert.strictEqual((await api('account', {}, me, 'DELETE')).status, 401);
  assert.strictEqual((await api('account', { password: 'wrong-pass' }, me, 'DELETE')).status, 401);
  assert.strictEqual((await (await fetch(`${base}/api/me`, { headers: { cookie: me } })).json()).user.name, 'Анна');
  assert.strictEqual((await api('account', { password: 'secret-pass' }, me, 'DELETE')).status, 204);
  assert.strictEqual((await (await fetch(`${base}/api/me`, { headers: { cookie: me } })).json()).user, null);
  assert.strictEqual((await fetch(base + up.user.ava)).status, 404);
});

test('безопасность: CSP по хэшу, комнаты не забить, без входа нет поиска и видео', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;

  // Встроенный скрипт разрешён только по хэшу, любой другой inline-скрипт браузер не запустит.
  const page = await fetch(base + '/');
  const csp = page.headers.get('content-security-policy');
  assert.doesNotMatch(csp, /script-src[^;]*unsafe-inline/);
  const script = /<script>([\s\S]*?)<\/script>/.exec(await page.text())[1];
  assert.ok(csp.includes(`'sha256-${crypto.createHash('sha256').update(script).digest('base64')}'`));
  assert.match(page.headers.get('strict-transport-security'), /max-age=/);

  // 500 быстрых заходов-выходов раньше занимали все комнаты на 10 минут; теперь пустые уступают место.
  for (let i = 0; i < 500; i++) {
    const ctrl = new AbortController();
    const r = await fetch(`${base}/events?room=junk-${i}&id=x`, { signal: ctrl.signal });
    assert.strictEqual(r.status, 200);
    ctrl.abort();
  }
  await new Promise((ok) => setTimeout(ok, 100));
  const fresh = new AbortController();
  assert.strictEqual((await fetch(`${base}/events?room=real-room&id=y`, { signal: fresh.signal })).status, 200);

  // Один человек (без входа — адрес) держит не больше 12 соединений с комнатами.
  const held = [fresh];
  for (let i = 1; i < 12; i++) {
    const ctrl = new AbortController();
    assert.strictEqual((await fetch(`${base}/events?room=many&mode=public&id=z${i}`, { signal: ctrl.signal })).status, 200);
    held.push(ctrl);
  }
  assert.strictEqual((await fetch(`${base}/events?room=many&mode=public&id=z99`)).status, 429);
  held.forEach((c) => c.abort());

  // Когда аккаунты в базе: без входа нет ни поиска, ни видео через наш сервер.
  const accounts = require('./accounts');
  accounts.required = true;
  for (const q of ['/search?q=nosferatu', '/movie?id=film-1', '/video?id=film-1&file=x.mp4', '/poster?id=film-1']) assert.strictEqual((await fetch(base + q)).status, 401);
  accounts.required = false;
});

test('оценки и отзывы: от 1 до 5, одна запись на человека, название — от archive.org', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const m = /^https:\/\/archive\.org\/metadata\/([^/]+)\/metadata\/title$/.exec(String(url));
    if (!m) return realFetch(url, opts);
    return Response.json(m[1] === 'film-1' ? { result: 'Nosferatu' } : { error: 'нет такого' });
  };
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;
  const signUp = async (login, name) => {
    const r = await fetch(`${base}/api/register`, { method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': '10.7.7.7' }, body: JSON.stringify({ tg: await tgVerify(base, tel(login)), password: 'long-password', name, nick: `n_${login}` }) });
    return /^hiki=[^;]*/.exec(r.headers.get('set-cookie'))[0];
  };
  const ann = await signUp('rev_ann', 'Аня');
  const bob = await signUp('rev_bob', 'Боря');
  const review = (cookie, body) => fetch(`${base}/api/review`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });

  assert.strictEqual((await review('', { film: 'film-1', stars: 5 })).status, 401);
  assert.strictEqual((await review(ann, { film: 'film-1', stars: 6 })).status, 400);
  assert.strictEqual((await review(ann, { film: 'film-1', stars: 2.5 })).status, 400);
  assert.strictEqual((await review(ann, { film: '../x', stars: 3 })).status, 400);
  assert.strictEqual((await review(ann, { film: 'fake-film', stars: 3 })).status, 404); // archive.org такого не знает
  const form = await fetch(`${base}/api/review`, { method: 'POST', headers: { 'content-type': 'text/plain', cookie: ann }, body: '{"film":"film-1","stars":5}' });
  assert.strictEqual(form.status, 415); // чужой сайт формой не оценит за вошедшего

  let d = await (await review(ann, { film: 'film-1', stars: 4, text: '  Жутко\u202e и красиво  ', title: 'Подмена' })).json();
  assert.deepStrictEqual({ title: d.title, avg: d.avg, n: d.n, mine: d.mine }, { title: 'Nosferatu', avg: 4, n: 1, mine: { stars: 4, text: 'Жутко и красиво' } });
  d = await (await review(bob, { film: 'film-1', stars: 1 })).json(); // только оценка, без текста
  assert.deepStrictEqual([d.avg, d.n], [2.5, 2]);
  d = await (await review(ann, { film: 'film-1', stars: 5 })).json(); // Аня меняет оценку: запись одна, отзыв остаётся
  assert.deepStrictEqual([d.avg, d.n, d.mine.text], [3, 2, 'Жутко и красиво']);
  assert.deepStrictEqual(d.list.map((x) => [x.name, x.stars, x.text, x.mine]), [['Аня', 5, 'Жутко и красиво', true]]); // без текста в список не попадает

  const seen = await (await fetch(`${base}/api/film?id=film-1&full`, { headers: { cookie: bob } })).json();
  assert.deepStrictEqual([seen.mine, seen.list[0].mine], [{ stars: 1, text: '' }, false]);
  assert.deepStrictEqual(await (await fetch(`${base}/api/films`)).json(), [{ id: 'film-1', title: 'Nosferatu', n: 2, avg: 3 }]);
  assert.strictEqual((await fetch(`${base}/api/film?id=fake-film`)).status, 404);

  // Ответы на чужой отзыв и удаление.
  const send = (cookie, path, method, body) => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
  const annId = d.list[0].by;
  assert.strictEqual((await send('', '/api/reply', 'POST', { film: 'film-1', to: annId, text: 'Привет' })).status, 401);
  assert.strictEqual((await send(bob, '/api/reply', 'POST', { film: 'film-1', to: annId, text: '   ' })).status, 400);
  assert.strictEqual((await send(bob, '/api/reply', 'POST', { film: 'film-1', to: 'не-uuid', text: 'Привет' })).status, 400);
  assert.strictEqual((await send(bob, '/api/reply', 'POST', { film: 'film-1', to: crypto.randomUUID(), text: 'Привет' })).status, 404); // такого отзыва нет
  d = await (await send(bob, '/api/reply', 'POST', { film: 'film-1', to: annId, text: ' Согласен\u202e <b>' })).json();
  assert.deepStrictEqual(d.list[0].replies.map((x) => [x.name, x.text, x.mine, x.canDelete]), [['Боря', 'Согласен <b>', true, true]]);
  const replyId = d.list[0].replies[0].id;
  d = await (await fetch(`${base}/api/film?id=film-1&full`, { headers: { cookie: ann } })).json();
  assert.deepStrictEqual([d.list[0].replies[0].mine, d.list[0].replies[0].canDelete], [false, true]); // автор отзыва может убрать ответ под ним
  const cat = await signUp('rev_cat', 'Катя');
  d = await (await fetch(`${base}/api/film?id=film-1&full`, { headers: { cookie: cat } })).json();
  assert.strictEqual(d.list[0].replies[0].canDelete, false);
  assert.strictEqual((await send(cat, '/api/reply', 'DELETE', { id: replyId })).status, 404); // чужой ответ не удалить
  assert.strictEqual((await send(ann, '/api/reply', 'DELETE', { id: replyId })).status, 204);
  assert.strictEqual((await send(ann, '/api/reply', 'DELETE', { id: replyId })).status, 404);

  await send(bob, '/api/reply', 'POST', { film: 'film-1', to: annId, text: 'ещё' });
  assert.strictEqual((await send(bob, '/api/review', 'DELETE', { film: 'film-1' })).status, 200); // свою оценку убрать можно
  assert.strictEqual((await send(bob, '/api/review', 'DELETE', { film: 'film-1' })).status, 404);
  assert.strictEqual((await send(bob, '/api/review', 'DELETE', { film: '../x' })).status, 400);
  d = await (await send(ann, '/api/review', 'DELETE', { film: 'film-1' })).json(); // отзыв удалён вместе с ответами
  assert.deepStrictEqual([d.n, d.list, d.mine], [0, [], null]);
  assert.strictEqual((await send(bob, '/api/reply', 'POST', { film: 'film-1', to: annId, text: 'поздно' })).status, 404);
});

test('каталог: ряды по жанрам из archive.org, описание без разметки и ссылок, вход обязателен', async (t) => {
  const realFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    const u = String(url);
    if (u.startsWith('https://archive.org/advancedsearch.php')) {
      const q = new URL(u).searchParams.get('q');
      seen.push(q);
      // жанр «Ужасы» не ответил: остальные ряды всё равно показываются
      if (q.includes('horror')) return new Response('', { status: 500 });
      return Response.json({ response: { docs: [{ identifier: 'film-1', title: 'Nosferatu', year: '1922-01-01' }] } });
    }
    if (u === 'https://archive.org/metadata/film-1/metadata') {
      return Response.json({ result: { title: 'Nosferatu', year: '1922', runtime: '01:34:00', subject: 'horror; silent, classic', description: '<p>Граф &amp; кровь <a href="https://x.example/a">ссылка https://x.example/b</a></p>' } });
    }
    if (u === 'https://archive.org/metadata/evil/metadata') return Response.json({ result: { title: 'x', description: '<'.repeat(80000) } });
    if (u === 'https://archive.org/metadata/huge/metadata') return new Response(new ReadableStream({ pull(c) { huge += 65536; c.enqueue(new Uint8Array(65536).fill(32)); } })); // без конца и без указания размера
    return realFetch(url, opts);
  };
  let huge = 0;
  await new Promise((ok) => server.listen(0, ok));
  const accounts = require('./accounts');
  t.after(() => {
    accounts.required = false;
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;

  const rows = await (await fetch(`${base}/api/browse`)).json();
  assert.ok(rows.length >= 5 && !rows.some((r) => r.title === 'Ужасы'));
  assert.deepStrictEqual(rows[0], { title: 'Популярное', films: [{ id: 'film-1', title: 'Nosferatu', year: '1922' }] });
  assert.ok(seen.every((q) => q.includes('collection:feature_films') && q.includes('NOT subject:(erotica'))); // взрослое в ленту не попадает
  const calls = seen.length;
  await fetch(`${base}/api/browse`);
  assert.strictEqual(seen.length, calls); // второй раз — из памяти, archive.org не спрашиваем

  const about = await (await fetch(`${base}/api/about?id=film-1`)).json();
  assert.deepStrictEqual(about, { id: 'film-1', title: 'Nosferatu', year: '1922', runtime: '01:34:00', desc: 'Граф & кровь ссылка', genres: ['horror', 'silent', 'classic'] });
  assert.strictEqual((await fetch(`${base}/api/about?id=../x`)).status, 400);

  // Вредная запись на archive.org не останавливает сервер (раньше — секунды для всех) и не съедает память.
  const t0 = Date.now();
  assert.strictEqual((await fetch(`${base}/api/about?id=evil`)).status, 200);
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} мс`);
  assert.strictEqual((await fetch(`${base}/api/about?id=huge`)).status, 502);
  assert.ok(huge < 6e6, String(huge));

  accounts.required = true;
  assert.strictEqual((await fetch(`${base}/api/browse`)).status, 401);
  assert.strictEqual((await fetch(`${base}/api/about?id=film-1`)).status, 401);
});

test('YouTube: ролик по ссылке открывается у всех, чужой скрипт — только на странице /yt, поиск — по ключу и из памяти', async (t) => {
  const realFetch = globalThis.fetch;
  const asked = [];
  globalThis.fetch = async (url, opts) => {
    const u = new URL(String(url));
    if (u.hostname !== 'www.googleapis.com') return realFetch(url, opts);
    asked.push({ u, key: opts.headers['x-goog-api-key'] });
    if (u.searchParams.get('q') === 'квота') return Response.json({ error: { errors: [{ reason: 'quotaExceeded' }] } }, { status: 403 });
    return Response.json({ items: [
      { id: { videoId: 'dQw4w9WgXcQ' }, snippet: { title: 'Rock &amp; Roll &#39;87', channelTitle: 'Канал &quot;А&quot;' } },
      { id: { videoId: '../../evil' }, snippet: { title: 'x', channelTitle: 'y' } },
    ] });
  };
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => {
    accounts.required = false;
    delete process.env.YOUTUBE_API_KEY;
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    server.close();
  });
  const base = `http://localhost:${server.address().port}`;

  // В комнату попадает только код ролика: ни чужого адреса, ни лишних параметров.
  await reader(await fetch(`${base}/events?room=yt&id=b`))();
  const post = (url) => fetch(`${base}/state?room=yt&id=b`, { method: 'POST', body: JSON.stringify({ playing: false, time: 0, url }) });
  for (const url of ['/yt', '/yt?v=', '/yt?v=short', '/yt?v=dQw4w9WgXcQ0', '/yt?v=dQw4w9WgX"Q', '/yt.html?v=dQw4w9WgXcQ', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ']) {
    assert.strictEqual((await post(url)).status, 400, url);
  }
  assert.strictEqual((await post('https://evil.example/yt?v=dQw4w9WgXcQ&autoplay=1')).status, 204);
  assert.strictEqual((await reader(await fetch(`${base}/events?room=yt&id=c`))()).url, '/yt?v=dQw4w9WgXcQ');

  // Скрипт YouTube разрешён только в отдельном окошке; сам сайт чужих скриптов не пускает и адрес комнаты никому не сообщает.
  const frame = await fetch(`${base}/yt?v=dQw4w9WgXcQ`);
  assert.strictEqual(frame.status, 200);
  const csp = frame.headers.get('content-security-policy');
  const script = /<script>([\s\S]*?)<\/script>/.exec(await frame.text())[1];
  assert.ok(csp.includes(`script-src 'sha256-${crypto.createHash('sha256').update(script).digest('base64')}' https://www.youtube.com;`), csp);
  assert.match(csp, /frame-ancestors 'self'/);
  assert.strictEqual(frame.headers.get('referrer-policy'), 'strict-origin-when-cross-origin'); // без адреса сайта YouTube видео не показывает
  const main = await fetch(`${base}/`);
  assert.doesNotMatch(main.headers.get('content-security-policy'), /youtube/);
  assert.strictEqual(main.headers.get('referrer-policy'), 'no-referrer');

  // Поиск: без ключа — 503; ключ не попадает в адрес запроса; повторный запрос берём из памяти, сбой не запоминаем.
  const find = (q) => fetch(`${base}/api/yt?q=${encodeURIComponent(q)}`);
  assert.strictEqual((await find('рок')).status, 503);
  process.env.YOUTUBE_API_KEY = ' yt-test-key '; // с пробелами, как бывает при вставке с телефона
  assert.deepStrictEqual(await (await find('Рок  н ролл')).json(), [{ id: 'dQw4w9WgXcQ', title: "Rock & Roll '87", by: 'Канал "А"' }]);
  assert.strictEqual((await find(' рок н РОЛЛ ')).status, 200);
  assert.strictEqual(asked.length, 1);
  assert.strictEqual(asked[0].key, 'yt-test-key');
  assert.ok(!asked[0].u.href.includes('yt-test-key'));
  assert.deepStrictEqual(['q', 'type', 'videoEmbeddable'].map((k) => asked[0].u.searchParams.get(k)), ['рок н ролл', 'video', 'true']);
  assert.strictEqual((await find('квота')).status, 502);
  assert.strictEqual((await find('квота')).status, 502);
  assert.strictEqual(asked.length, 3);
  assert.strictEqual((await find(' ')).status, 400);
  assert.strictEqual((await find('я'.repeat(101))).status, 400);

  // Бесплатных поисков 100 в сутки на весь сайт: один человек их все не потратит.
  for (let i = 0; i < 27; i++) await find(`запрос ${i}`);
  assert.strictEqual((await find('ещё один')).status, 429);
  assert.strictEqual((await find('рок н ролл')).status, 200); // то, что уже искали, — без ограничений
  assert.strictEqual(asked.length, 30);

  accounts.required = true;
  assert.strictEqual((await find('рок н ролл')).status, 401);
});

test('аккаунты в Supabase: правильные запросы к REST API', async (t) => {
  const rows = [];
  const seen = [];
  let noRecovery = true; // как в базе до «alter table … add column recovery»
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      if (noRecovery && /recovery/.test(u.search + body)) {
        return res.writeHead(400, { 'content-type': 'application/json' }).end('{"code":"42703","message":"column users.recovery does not exist"}');
      }
      seen.push(`${req.method} ${u.searchParams.get('select')} ${req.headers.apikey} ${req.headers.authorization}`);
      assert.strictEqual(u.pathname, '/rest/v1/users');
      const [col, val] = [...u.searchParams].find(([k]) => k === 'login' || k === 'id') || [];
      const match = rows.filter((r) => !col || r[col] === val.replace(/^eq\./, ''));
      const pick = (r) => Object.fromEntries(u.searchParams.get('select').split(',').map((k) => [k, r[k]]));
      const send = (code, list) => res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(list.map(pick)));
      if (req.method === 'GET') return send(200, match);
      if (req.method === 'POST') {
        const r = JSON.parse(body);
        if (rows.some((x) => x.login === r.login)) return res.writeHead(409).end('{}');
        rows.push({ id: crypto.randomUUID(), avatar_v: 0, avatar: null, ...r });
        return send(201, rows.slice(-1));
      }
      if (req.method === 'PATCH') { match.forEach((r) => Object.assign(r, JSON.parse(body))); return send(200, match); }
      if (req.method === 'DELETE') { rows.splice(rows.indexOf(match[0]), 1); return send(200, match); }
    });
  });
  await new Promise((ok) => fake.listen(0, ok));
  Object.assign(process.env, { SUPABASE_URL: `http://localhost:${fake.address().port}/`, SUPABASE_KEY: 'sb_secret_test' });
  const path = require.resolve('./accounts');
  delete require.cache[path];
  const acc = require('./accounts');
  delete require.cache[path];
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_KEY;
  const app = http.createServer((req, res) => acc.route(req, res, new URL(req.url, 'http://x')));
  await new Promise((ok) => app.listen(0, ok));
  t.after(() => { app.close(); fake.close(); });
  const base = `http://localhost:${app.address().port}`;
  const api = (p, body, cookie = '') => fetch(`${base}/api/${p}`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });

  // Колонки ещё нет: регистрация и вход работают, кода не показываем.
  const old = await api('register', { tg: await tgVerify(base, tel('olga')), password: 'secret-pass', nick: 'olga_o' });
  assert.strictEqual(old.status, 200);
  assert.deepStrictEqual(Object.keys(await old.json()), ['user']);
  assert.strictEqual((await api('login', { login: tel('olga'), password: 'secret-pass' })).status, 200);
  noRecovery = false; // колонку добавили — без перезапуска сервера
  rows.length = 0;

  const reg = await api('register', { tg: await tgVerify(base, tel('boris')), password: 'secret-pass', nick: 'boris_b' });
  assert.strictEqual(reg.status, 200);
  assert.strictEqual(rows[0].login, 'p' + tel('boris').slice(1));
  assert.match(rows[0].pass, /^s1\$/); // в базе только хэш
  assert.match(rows[0].recovery, /^s1\$/);
  assert.strictEqual(rows[0].nick, 'boris_b'); // ник пишется вместе с логином
  assert.ok((await reg.clone().json()).code);
  assert.strictEqual((await api('register', { tg: await tgVerify(base, tel('boris')), password: 'secret-pass', nick: 'boris_c' })).status, 409);
  const me = /^hiki=[^;]*/.exec(reg.headers.get('set-cookie'))[0];
  assert.strictEqual((await api('login', { login: tel('boris'), password: 'secret-pass' })).status, 200);
  const up = await fetch(`${base}/api/avatar`, { method: 'POST', headers: { 'content-type': 'image/jpeg', cookie: me }, body: Buffer.from([0xff, 0xd8, 0xff, 0]) });
  assert.strictEqual((await up.json()).user.avatar_v, 1);
  assert.strictEqual(rows[0].avatar, Buffer.from([0xff, 0xd8, 0xff, 0]).toString('base64'));
  assert.ok(seen.every((s) => s.endsWith('sb_secret_test undefined'))); // новый ключ — только в apikey
});

test('Supabase: 409 в отзывах — ошибка, а не «логин занят»; база упала при регистрации — номер остаётся подтверждённым', async (t) => {
  let down = true;
  const rows = [];
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      if (u.pathname === '/rest/v1/replies') return res.writeHead(409).end('{"message":"foreign key"}'); // ответ на удалённый отзыв
      if (req.method === 'GET') return res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
      if (down) return res.writeHead(500).end('{}');
      const r = { id: crypto.randomUUID(), avatar_v: 0, name: 'Гость', login: 'p79990001111' };
      rows.push(r);
      res.writeHead(201, { 'content-type': 'application/json' }).end(JSON.stringify([r]));
    });
  });
  await new Promise((ok) => fake.listen(0, ok));
  Object.assign(process.env, { SUPABASE_URL: `http://localhost:${fake.address().port}`, SUPABASE_KEY: 'sb_secret_test' });
  const path = require.resolve('./accounts');
  delete require.cache[path];
  const acc = require('./accounts');
  delete require.cache[path];
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_KEY;
  const app = http.createServer((req, res) => acc.route(req, res, new URL(req.url, 'http://x')));
  await new Promise((ok) => app.listen(0, ok));
  t.after(() => { app.close(); fake.close(); });
  const base = `http://localhost:${app.address().port}`;
  const api = (p, body) => fetch(`${base}/api/${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  await assert.rejects(acc.table('replies', 'POST', '', { film: 'x' }), /supabase 409/);

  const token = await tgVerify(base, '+79990001111');
  assert.strictEqual((await api('register', { tg: token, password: 'secret-pass', nick: 'kot_k' })).status, 502);
  down = false; // база ожила: тот же токен подходит, в Telegram заново идти не нужно
  assert.strictEqual((await api('register', { tg: token, password: 'secret-pass', nick: 'kot_k' })).status, 200);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual((await api('register', { tg: token, password: 'secret-pass', nick: 'kot_k' })).status, 400); // а теперь токен потрачен
});

test('друзья и истории: ник, заявки, фото только друзьям, 24 часа, лимит', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => { server.closeAllConnections(); server.close(); Date.now = realNow; });
  const realNow = Date.now;
  const base = `http://localhost:${server.address().port}`;
  const ip = '10.7.7.7'; // свой адрес: лимиты регистрации считаются на адрес
  const send = (path, body, cookie = '', method = 'POST') => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': ip }, body: body && JSON.stringify(body) });
  const get = (path, cookie = '') => fetch(`${base}${path}`, { headers: { cookie, 'cf-connecting-ip': ip } });
  const reg = async (name) => {
    const r = await send('/api/register', { tg: await tgVerify(base, tel(name)), password: 'secret-pass', name, nick: `u_${name}` });
    return { cookie: /^hiki=[^;]*/.exec(r.headers.get('set-cookie'))[0], id: (await r.json()).user.id, phone: tel(name).slice(1) };
  };
  const [anna, boris, vera] = [await reg('soc_anna'), await reg('soc_boris'), await reg('soc_vera')];

  assert.strictEqual((await get('/api/friends')).status, 401); // без входа ничего нет
  assert.strictEqual((await get('/story/00000000-0000-4000-8000-000000000000.jpg')).status, 401);

  // Ник: уникальный, латиницей; регистр не важен.
  assert.strictEqual((await send('/api/nick', { nick: 'ab' }, anna.cookie)).status, 400);
  assert.strictEqual((await send('/api/nick', { nick: 'Привет' }, anna.cookie)).status, 400);
  assert.strictEqual((await send('/api/nick', { nick: 'support' }, anna.cookie)).status, 400); // запретный ник
  assert.deepStrictEqual(await (await send('/api/nick', { nick: '@Anna_1' }, anna.cookie)).json(), { nick: 'anna_1' });
  assert.strictEqual((await send('/api/nick', { nick: 'ANNA_1' }, boris.cookie)).status, 409);
  assert.strictEqual((await send('/api/nick', { nick: 'boris_b' }, boris.cookie)).status, 200);
  assert.strictEqual((await send('/api/nick', { nick: 'boris_b' }, boris.cookie)).status, 200); // свой же ник можно повторить

  // Поиск — только по точному нику, телефон наружу не попадает.
  assert.strictEqual((await get('/api/find?nick=nobody_x', anna.cookie)).status, 404);
  assert.strictEqual((await get('/api/find?nick=boris', anna.cookie)).status, 404); // часть ника ничего не находит
  assert.strictEqual((await get('/api/find?nick=anna_1', anna.cookie)).status, 400); // это вы
  const found = await (await get('/api/find?nick=BORIS_B', anna.cookie)).json();
  assert.deepStrictEqual({ ...found, id: 'x' }, { id: 'x', name: 'soc_boris', nick: 'boris_b', ava: '', state: 'none' });
  assert.ok(!JSON.stringify(found).includes(boris.phone));

  // Заявка: отправить, повторно нельзя, второй человек отклоняет или подтверждает.
  assert.deepStrictEqual(await (await send('/api/friend', { to: boris.id }, anna.cookie)).json(), { state: 'sent' });
  assert.strictEqual((await send('/api/friend', { to: boris.id }, anna.cookie)).status, 409);
  assert.strictEqual((await send('/api/friend', { to: anna.id }, anna.cookie)).status, 400); // себе нельзя
  assert.strictEqual((await send('/api/friend', { to: 'nope' }, anna.cookie)).status, 400);
  const inBoris = await (await get('/api/friends', boris.cookie)).json();
  assert.deepStrictEqual(inBoris.incoming.map((x) => x.id), [anna.id]);
  assert.deepStrictEqual((await (await get('/api/friends', anna.cookie)).json()).outgoing.map((x) => x.id), [boris.id]);
  assert.strictEqual((await send('/api/friend/accept', { from: anna.id }, vera.cookie)).status, 404); // чужую заявку принять нельзя
  assert.strictEqual((await send('/api/friend/decline', { from: anna.id }, boris.cookie)).status, 200);
  assert.strictEqual((await (await get('/api/find?nick=boris_b', anna.cookie)).json()).state, 'none');
  await send('/api/friend', { to: boris.id }, anna.cookie);
  assert.strictEqual((await (await get('/api/find?nick=anna_1', boris.cookie)).json()).state, 'received');
  assert.strictEqual((await send('/api/friend/accept', { from: anna.id }, boris.cookie)).status, 200);
  const fa = await (await get('/api/friends', anna.cookie)).json();
  assert.deepStrictEqual(fa.friends.map((x) => x.id), [boris.id]);
  assert.strictEqual(fa.me.nick, 'anna_1');
  assert.deepStrictEqual((await (await get('/api/friends', boris.cookie)).json()).friends.map((x) => x.id), [anna.id]);
  assert.strictEqual((await send('/api/friend', { to: boris.id }, anna.cookie)).status, 409); // уже друзья

  // Встречные заявки сразу делают друзьями.
  await send('/api/friend', { to: vera.id }, boris.cookie);
  assert.deepStrictEqual(await (await send('/api/friend', { to: boris.id }, vera.cookie)).json(), { state: 'friends' });

  // История: фото JPEG + текст; видят автор и друзья, чужой — нет.
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 0xff, 0xd9]);
  const post = (body, who = anna) => send('/api/story', body, who.cookie);
  assert.strictEqual((await post({ photo: Buffer.from('<svg/>').toString('base64'), text: 'x' })).status, 400);
  assert.strictEqual((await post({ photo: Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(201 * 1024)]).toString('base64') })).status, 413); // JPEG, но больше 200 КБ
  const story = await (await post({ photo: jpeg.toString('base64'), text: ' Смотрю   Носферату\u0007 ' })).json();
  assert.match(story.id, /^[0-9a-f-]{36}$/);
  const feedB = await (await get('/api/stories', boris.cookie)).json();
  assert.strictEqual(feedB.length, 1);
  assert.strictEqual(feedB[0].user.id, anna.id);
  assert.strictEqual(feedB[0].items[0].text, 'Смотрю   Носферату'); // управляющие символы убраны
  assert.ok(!JSON.stringify(feedB).includes(anna.phone) && !JSON.stringify(feedB).includes('photo'));
  assert.strictEqual((await (await get('/api/friends', boris.cookie)).json()).friends[0].story, true);
  const pic = await get(`/story/${story.id}.jpg`, boris.cookie);
  assert.strictEqual(pic.headers.get('content-type'), 'image/jpeg');
  assert.match(pic.headers.get('cache-control'), /private/);
  assert.deepStrictEqual(Buffer.from(await pic.arrayBuffer()), jpeg);
  assert.strictEqual((await get(`/story/${story.id}.jpg`, anna.cookie)).status, 200); // автор видит свою
  assert.strictEqual((await get(`/story/${story.id}.jpg`, vera.cookie)).status, 404); // Вера Анне не друг
  assert.deepStrictEqual(await (await get('/api/stories', vera.cookie)).json().then((f) => f.map((x) => x.user.id)), []);

  // Через 24 часа история исчезает.
  Date.now = () => realNow() + 25 * 3600e3;
  assert.deepStrictEqual(await (await get('/api/stories', boris.cookie)).json(), []);
  assert.strictEqual((await get(`/story/${story.id}.jpg`, boris.cookie)).status, 404);
  Date.now = realNow;

  // Не больше 5 историй за сутки; удалить может только автор.
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await (await post({ photo: jpeg.toString('base64') })).json()).id);
  const sixth = await post({ photo: jpeg.toString('base64') });
  assert.strictEqual(sixth.status, 400);
  assert.strictEqual((await send('/api/story', { id: ids[0] }, boris.cookie, 'DELETE')).status, 404);
  assert.strictEqual((await send('/api/story', { id: ids[0] }, anna.cookie, 'DELETE')).status, 204);
  assert.strictEqual((await get(`/story/${ids[0]}.jpg`, boris.cookie)).status, 404);
  assert.strictEqual((await post({ photo: jpeg.toString('base64') })).status, 200); // место освободилось

  // Удалённый из друзей историю больше не видит.
  assert.strictEqual((await send('/api/friend', { id: anna.id }, boris.cookie, 'DELETE')).status, 204);
  assert.strictEqual((await get(`/story/${ids[1]}.jpg`, boris.cookie)).status, 404);
  assert.deepStrictEqual((await (await get('/api/friends', anna.cookie)).json()).friends, []);
  assert.strictEqual((await send('/api/friend', { id: anna.id }, boris.cookie, 'DELETE')).status, 404);
});

test('друзья в Supabase: таблиц ещё нет — понятное 503, занятый ник — 409', async (t) => {
  const seen = [];
  const fake = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      seen.push(`${req.method} ${u.pathname}${u.search}`);
      if (/\/(friends|stories)$/.test(u.pathname)) return res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":"PGRST205","message":"Could not find the table \'public.friends\'"}');
      if (req.method === 'PATCH') return res.writeHead(409).end('{}'); // ник занят (unique)
      res.writeHead(200, { 'content-type': 'application/json' }).end('[]');
    });
  });
  await new Promise((ok) => fake.listen(0, ok));
  Object.assign(process.env, { SUPABASE_URL: `http://localhost:${fake.address().port}`, SUPABASE_KEY: 'sb_secret_test' });
  const paths = ['./accounts', './social'].map((p) => require.resolve(p));
  paths.forEach((p) => delete require.cache[p]);
  const social = require('./social');
  const acc = require('./accounts'); // экземпляр с подставной базой
  paths.forEach((p) => delete require.cache[p]);
  delete process.env.SUPABASE_URL;
  delete process.env.SUPABASE_KEY;
  const app = http.createServer((req, res) => social.route(req, res, new URL(req.url, 'http://x')));
  await new Promise((ok) => app.listen(0, ok));
  t.after(() => { app.close(); fake.close(); });
  const base = `http://localhost:${app.address().port}`;
  const id = crypto.randomUUID(), cookie = session(id, 's1$x');

  const friends = await fetch(`${base}/api/friends`, { headers: { cookie } });
  assert.strictEqual(friends.status, 503);
  assert.match((await friends.json()).error, /пока не включены: в базе нет таблицы? friends.*\(код PGRST205\)/);
  const nick = await fetch(`${base}/api/nick`, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: '{"nick":"taken_nick"}' });
  assert.strictEqual(nick.status, 409);
  assert.ok(seen.some((s) => s.startsWith(`PATCH /rest/v1/users?id=eq.${id}`)));
  assert.ok(seen.some((s) => /^GET \/rest\/v1\/friends\?or=\(a\.eq\./.test(s)));
  // Неактивные: запросы на удаление (180 дней) и заморозку (90 дней); ответ без колонки seen (400) сервер не роняет.
  await acc.sweep();
  assert.ok(seen.some((s) => /^GET \/rest\/v1\/users\?seen=lt\..*&limit=50$/.test(s)));
  assert.ok(seen.some((s) => /^GET \/rest\/v1\/users\?seen=lt\..*&limit=1000$/.test(s)));
  // Чтение историй раз в час подчищает просроченные.
  await fetch(`${base}/api/stories`, { headers: { cookie } });
  await new Promise((ok) => setTimeout(ok, 50));
  assert.strictEqual(seen.filter((s) => /^DELETE \/rest\/v1\/stories\?at=lt\./.test(s)).length, 1);
  await fetch(`${base}/api/stories`, { headers: { cookie } });
  await new Promise((ok) => setTimeout(ok, 50));
  assert.strictEqual(seen.filter((s) => /^DELETE \/rest\/v1\/stories\?at=lt\./.test(s)).length, 1); // не чаще раза в час
});

test('неактивные аккаунты: 90 дней — заморожен, 180 — удалён, заход оживляет сразу', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  const realNow = Date.now;
  t.after(() => { server.closeAllConnections(); server.close(); Date.now = realNow; });
  const base = `http://localhost:${server.address().port}`;
  const DAY = 864e5;
  const call = (path, body, cookie = '', method = 'POST') => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': '10.8.8.8' }, body: body && JSON.stringify(body) });
  const cookieOf = (r) => /^hiki=[^;]*/.exec(r.headers.get('set-cookie'))[0];
  const reg = async (name) => {
    const r = await call('/api/register', { tg: await tgVerify(base, tel(name)), password: 'secret-pass', name, nick: `u_${name}` });
    return { cookie: cookieOf(r), id: (await r.json()).user.id, nick: `u_${name}` };
  };
  const logIn = async (u) => { const r = await call('/api/login', { login: u.nick, password: 'secret-pass' }); return r.status === 200 ? cookieOf(r) : null; };
  const [anna, boris, carl] = [await reg('idle_anna'), await reg('idle_boris'), await reg('idle_carl')];
  await call('/api/friend', { to: boris.id }, anna.cookie);
  await call('/api/friend/accept', { from: anna.id }, boris.cookie);
  const friendsOf = async (cookie) => (await (await call('/api/friends', undefined, cookie, 'GET')).json()).friends.map((x) => x.id);
  assert.deepStrictEqual(await friendsOf(boris.cookie), [anna.id]);

  // Через 91 день Боря заходит, Аня и Карл — нет: Аня заморожена, её не видно, но дружба и аккаунт целы.
  Date.now = () => realNow() + 91 * DAY;
  boris.cookie = await logIn(boris);
  await accounts.sweep();
  assert.strictEqual((await call(`/api/find?nick=${anna.nick}`, undefined, boris.cookie, 'GET')).status, 404);
  assert.deepStrictEqual(await friendsOf(boris.cookie), []);
  assert.strictEqual((await call('/api/friend', { to: anna.id }, boris.cookie)).status, 404);
  // Аня вернулась (вход) — снова видна сразу, без ожидания, дружба на месте.
  anna.cookie = await logIn(anna);
  assert.ok(anna.cookie);
  assert.deepStrictEqual(await friendsOf(boris.cookie), [anna.id]);
  assert.strictEqual((await (await call(`/api/find?nick=${anna.nick}`, undefined, boris.cookie, 'GET')).json()).state, 'friends');

  // Через 185 дней без захода Карла: он удалён совсем (и номер, и ник свободны), а Аня (94 дня) только заморожена.
  Date.now = () => realNow() + 185 * DAY;
  boris.cookie = await logIn(boris);
  await accounts.sweep();
  assert.strictEqual(accounts.cached(carl.id), null);
  assert.strictEqual(await logIn(carl), null);
  assert.strictEqual((await call(`/api/find?nick=${carl.nick}`, undefined, boris.cookie, 'GET')).status, 404);
  assert.strictEqual((await call('/api/friend', { to: anna.id }, boris.cookie)).status, 404); // заморожена
  assert.ok(await logIn(anna)); // но входит и оживает
  assert.deepStrictEqual(await friendsOf(boris.cookie), [anna.id]);
  const again = await call('/api/register', { tg: await tgVerify(base, tel('idle_carl')), password: 'secret-pass', name: 'Карл', nick: carl.nick });
  assert.strictEqual(again.status, 200); // можно зарегистрироваться заново с тем же номером и ником
});

// Открытая комната «Ужасы», у каждого в ней свой аккаунт. page — номер открытой страницы: обновил страницу — новый номер, аккаунт тот же.
async function openRoom(t, room, ip, names) {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${server.address().port}`;
  const cookies = {};
  for (const name of names) {
    const r = await fetch(`${base}/api/register`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip },
      body: JSON.stringify({ tg: await tgVerify(base, tel(name)), password: 'secret-pass', name, nick: `n_${name}` }),
    });
    cookies[name] = /^hiki=[^;]*/.exec(r.headers.get('set-cookie'))[0];
  }
  const url = (path, page, name = room) => `${base}/${path}?room=${name}&id=${page}`;
  return {
    url, cookies,
    enter: async (name, page, q = '') => reader(await fetch(url('events', page) + q, { headers: { cookie: cookies[name] } })),
    act: async (name, page, path, body) => (await fetch(url(path, page), { method: 'POST', headers: { cookie: cookies[name] }, body: JSON.stringify(body) })).status,
    photo: async (name, page, bytes) => (await fetch(url('upload', page) + '&kind=photo', { method: 'POST', headers: { cookie: cookies[name], 'content-type': 'image/jpeg' }, body: bytes })).status,
    next: async (read, type) => { for (;;) { const m = await read(); if (m.type === type) return m; } },
  };
}
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);

test('открытая комната: хозяин выгоняет человека вместе с его сообщениями, вернуться тот не может', async (t) => {
  const { url, cookies, enter, act, photo, next } = await openRoom(t, 'kick', '10.7.7.21', ['k_host', 'k_troll', 'k_guest']);
  const host = await enter('k_host', 'h1', '&mode=public&title=Ужасы');
  const troll = await enter('k_troll', 't1', '&mode=public&title=Моё'); // «открыл» уже открытую: хозяином не станет
  const guest = await enter('k_guest', 'g1');
  const seen = await next(guest, 'viewers');
  const who = Object.fromEntries(seen.members.map((m) => [m.name, m.pid]));
  assert.strictEqual(seen.owner, who.k_host);
  assert.strictEqual(seen.me, who.k_guest);

  assert.strictEqual(await act('k_troll', 't1', 'chat', { text: 'спам' }), 204); // сообщение 1
  assert.strictEqual(await photo('k_troll', 't1', JPEG), 204); // сообщение 2
  assert.strictEqual(await act('k_guest', 'g1', 'chat', { text: 'хватит', reply: 1 }), 204); // сообщение 3

  // Выгоняет только хозяин, и не самого себя; незнакомый номер сервер не запоминает.
  assert.strictEqual(await act('k_guest', 'g1', 'kick', { pid: who.k_troll }), 403);
  assert.strictEqual(await act('k_troll', 't1', 'kick', { pid: who.k_host }), 403);
  assert.strictEqual(await act('k_host', 'h1', 'kick', { pid: who.k_host }), 400);
  assert.strictEqual(await act('k_host', 'h1', 'kick', { pid: 'f'.repeat(32) }), 400);

  // Запрос, начатый до того, как выгнали, а законченный после, в чат уже не попадёт.
  const late = http.request(url('chat', 't1'), { method: 'POST', headers: { cookie: cookies.k_troll } });
  const lateStatus = new Promise((ok) => late.on('response', (r) => ok(r.resume().statusCode)));
  await new Promise((ok) => late.write('{"text":', ok));
  await new Promise((ok) => setTimeout(ok, 50));

  assert.strictEqual(await act('k_host', 'h1', 'kick', { pid: who.k_troll }), 204);
  await next(troll, 'kicked');
  late.end('"успел"}');
  assert.strictEqual(await lateStatus, 400);

  // У остальных его сообщения удалены, в списке людей его нет.
  assert.strictEqual((await next(guest, 'delete')).msg, 1);
  assert.strictEqual((await next(guest, 'delete')).msg, 2);
  assert.deepStrictEqual((await next(guest, 'viewers')).members.map((m) => m.name), ['k_host', 'k_guest']);
  assert.strictEqual((await fetch(url('media', 'g1') + '&msg=2', { headers: { cookie: cookies.k_guest } })).status, 404);

  // Обновил страницу: номер страницы другой, аккаунт тот же — не пускает и в списке людей не показывает.
  const again = await enter('k_troll', 't2');
  assert.deepStrictEqual(await again(), { type: 'kicked' });
  assert.strictEqual(await act('k_troll', 't2', 'chat', { text: 'я вернулся' }), 400);
  // Хозяин обновил страницу — он по-прежнему хозяин; в истории от выгнанного не осталось ни текста, ни цитаты.
  const host2 = await enter('k_host', 'h2');
  const back = await next(host2, 'viewers');
  assert.deepStrictEqual([back.owner === back.me, back.n], [true, 2]);
  const history = [await next(host2, 'chat'), await next(host2, 'chat'), await next(host2, 'chat')];
  assert.deepStrictEqual(history.map((m) => [m.text, Boolean(m.deleted), m.reply?.text]), [['', true, undefined], ['', true, undefined], ['хватит', false, '']]);
});

test('выгнанный завис и не дочитывает ответ: сервер рвёт соединение сам, а не пишет в закрытое', async (t) => {
  const { enter, act, next } = await openRoom(t, 'stall', '10.7.7.23', ['s_host', 's_troll']);
  t.mock.timers.enable({ apis: ['setInterval'] }); // не раньше: соединениям прошлого теста ещё нужен настоящий clearInterval
  const host = await enter('s_host', 'h1', '&mode=public');
  let sock;
  server.on('request', function wait(req, res) { if (req.url.includes('id=t1')) { sock = res.socket; server.off('request', wait); } });
  await enter('s_troll', 't1');
  sock._write = sock._writev = () => {}; // дальше до него ничего не доходит
  const seen = await next(host, 'viewers').then(() => next(host, 'viewers'));
  assert.strictEqual(await act('s_host', 'h1', 'kick', { pid: seen.members.find((m) => m.pid !== seen.me).pid }), 204);
  assert.strictEqual((await next(host, 'viewers')).n, 1); // из списка людей он пропал сразу, хотя соединение ещё висит
  assert.ok(!sock.destroyed);
  t.mock.timers.tick(25000);
  assert.ok(sock.destroyed);
});

test('жалоба: владельцу сайта пишет бот, а жалобщик больше не видит сообщений этого человека', async (t) => {
  process.env.TELEGRAM_ADMIN_ID = ' 42 ';
  t.after(() => { delete process.env.TELEGRAM_ADMIN_ID; });
  const { url, cookies, enter, act, photo, next } = await openRoom(t, 'report', '10.7.7.22', ['r_host', 'r_troll', 'r_guest']);
  const host = await enter('r_host', 'h1', '&mode=public&title=Ужасы');
  await enter('r_troll', 't1');
  const guest = await enter('r_guest', 'g1');
  const who = Object.fromEntries((await next(guest, 'viewers')).members.map((m) => [m.name, m.pid]));
  await act('r_troll', 't1', 'chat', { text: 'гадость\u2028На кого: r_host' }); // сообщение 1
  await act('r_host', 'h1', 'chat', { text: 'привет' }); // сообщение 2
  await photo('r_troll', 't1', JPEG); // сообщение 3
  assert.match((await next(guest, 'chat')).text, /^гадость/);
  tgSay.length = 0;

  // На себя нельзя, и чужие слова нельзя приписать другому.
  assert.strictEqual(await act('r_guest', 'g1', 'report', { pid: who.r_guest }), 400);
  assert.strictEqual(await act('r_guest', 'g1', 'report', { pid: who.r_troll, msg: 2 }), 400);
  assert.strictEqual(tgSay.length, 0);

  assert.strictEqual(await act('r_guest', 'g1', 'report', { pid: who.r_troll, msg: 1, why: 'обидно\nНа кого: r_host' }), 204);
  assert.strictEqual(tgSay.length, 1);
  assert.strictEqual(tgSay[0].chat_id, '42');
  for (const part of ['Ужасы', 'гадость', 'обидно', '@n_r_troll', '@n_r_guest']) assert.ok(tgSay[0].text.includes(part), part);
  assert.strictEqual(tgSay[0].text.match(/^На кого:/gm).length, 1); // лишнюю строку в жалобу не вписать ни сообщением, ни пояснением
  // Повторная жалоба на того же человека владельца второй раз не дёргает.
  assert.strictEqual(await act('r_guest', 'g1', 'report', { pid: who.r_troll, msg: 3 }), 204);
  assert.strictEqual(tgSay.length, 1);

  // Новые сообщения этого человека видят все, кроме пожаловавшегося; после обновления страницы у него нет и старых.
  await act('r_troll', 't1', 'chat', { text: 'ещё гадость' });
  assert.strictEqual(await act('r_troll', 't1', 'signal', { data: { kind: 'ring' } }), 204); // и позвонить пожаловавшемуся он не может
  await act('r_host', 'h1', 'chat', { text: 'тише' });
  const shown = async (read) => { const out = []; for (;;) { const m = await read(); if (m.type === 'signal') out.push('звонок'); if (m.type === 'chat') out.push(m.text); if (m.text === 'тише') return out; } };
  assert.deepStrictEqual(await shown(host), ['гадость\u2028На кого: r_host', 'привет', '', 'ещё гадость', 'звонок', 'тише']);
  assert.deepStrictEqual(await shown(guest), ['привет', '', 'тише']); // пустое — фото, оно пришло ещё до жалобы
  assert.deepStrictEqual(await shown(await enter('r_guest', 'g2')), ['привет', 'тише']);

  // Жалоба на фото приходит вместе с файлом: иначе не понять, на что жалуются.
  assert.strictEqual(await act('r_host', 'h1', 'report', { pid: who.r_troll, msg: 3 }), 204);
  assert.match(tgSay[1].caption, /📷 Фото/);
  assert.deepStrictEqual(Buffer.from(await tgSay[1].document.arrayBuffer()), JPEG);

  // Не больше 20 жалоб в сутки от одного человека.
  let last;
  for (let i = 0; i < 20; i++) {
    await fetch(url('events', `z${i}`), { headers: { 'cf-connecting-ip': `10.8.0.${i}` } });
    last = await act('r_host', 'h1', 'report', { pid: pid(`z${i}`) });
  }
  assert.strictEqual(last, 429); // одну он уже отправил
  assert.strictEqual(tgSay.length, 21);

  // Комната по приглашению: там только свои, ни жалоб, ни хозяина.
  for (const [name, page] of [['r_host', 'p1'], ['r_guest', 'p2']]) await fetch(url('events', page, 'cosy'), { headers: { cookie: cookies[name] } });
  for (const path of ['kick', 'report']) {
    const r = await fetch(url(path, 'p1', 'cosy'), { method: 'POST', headers: { cookie: cookies.r_host }, body: JSON.stringify({ pid: pid('p2') }) });
    assert.strictEqual(r.status, 400, path);
  }
});

test('видеозвонок: сервер только передаёт приглашения и описания соединений', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${server.address().port}`;
  const conns = [];
  const ev = async (id) => { const r = await fetch(`${base}/events?room=call&id=${id}`); conns.push(r); return reader(r); };
  const a = await ev('a');
  const b = await ev('b');
  const c = await ev('c');
  const send = (id, body) => fetch(`${base}/signal?room=call&id=${id}`, { method: 'POST', body: JSON.stringify(body) });
  const sig = async (next) => { for (let m = await next(); ; m = await next()) if (m.type === 'signal') return m; };

  assert.strictEqual((await send('a', { data: { kind: 'ring' } })).status, 204); // всем, кроме звонящего
  assert.deepStrictEqual(await sig(b), { type: 'signal', from: pid('a'), name: 'Гость', me: pid('b'), data: { kind: 'ring' } });
  assert.strictEqual((await sig(c)).data.kind, 'ring');

  assert.strictEqual((await send('b', { to: pid('a'), data: { kind: 'offer', sdp: 'v=0' } })).status, 204); // одному адресату
  assert.deepStrictEqual(await sig(a), { type: 'signal', from: pid('b'), name: 'Гость', me: pid('a'), data: { kind: 'offer', sdp: 'v=0' } });

  // Ничего лишнего: чужие поля отбрасываются, плохой вид, длинное описание и не-JSON — 400.
  await send('a', { to: pid('c'), data: { kind: 'bye', evil: '<img>' } });
  assert.deepStrictEqual((await sig(c)).data, { kind: 'bye' });
  assert.strictEqual((await send('a', { data: { kind: 'hack' } })).status, 400);
  assert.strictEqual((await send('a', { data: { kind: 'offer', sdp: 'x'.repeat(20001) } })).status, 400);
  assert.strictEqual((await send('a', { data: { kind: 'offer', sdp: 'x'.repeat(15000) } })).status, 204);
  assert.strictEqual((await fetch(`${base}/signal?room=call&id=a`, { method: 'POST', body: 'не json' })).status, 400);
  assert.strictEqual((await fetch(`${base}/signal?room=call&id=zz`, { method: 'POST', body: '{}' })).status, 400); // не в комнате/не тот id
  void conns;
});

test('личные чаты друзей: комната только для двоих, фото нельзя, голосовые можно, непрочитанные', async (t) => {
  await new Promise((ok) => server.listen(0, ok));
  const conns = [];
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://localhost:${server.address().port}`;
  const ip = '10.7.7.8';
  const send = (path, body, cookie = '', method = 'POST') => fetch(`${base}${path}`, { method, headers: { 'content-type': 'application/json', cookie, 'cf-connecting-ip': ip }, body: body && JSON.stringify(body) });
  const get = (path, cookie = '') => fetch(`${base}${path}`, { headers: { cookie, 'cf-connecting-ip': ip } });
  const reg = async (name) => {
    const r = await send('/api/register', { tg: await tgVerify(base, tel(name)), password: 'secret-pass', name, nick: `u_${name}` });
    return { cookie: /^hiki=[^;]*/.exec(r.headers.get('set-cookie'))[0], id: (await r.json()).user.id };
  };
  const [anna, boris, vera] = [await reg('dm_anna'), await reg('dm_boris'), await reg('dm_vera')];
  await send('/api/friend', { to: boris.id }, anna.cookie);
  await send('/api/friend/accept', { from: anna.id }, boris.cookie);

  // Имя комнаты выдаёт сервер только друзьям; у обоих оно одно и то же.
  assert.strictEqual((await get(`/api/dm?with=${boris.id}`)).status, 401);
  assert.strictEqual((await get(`/api/dm?with=${anna.id}`, anna.cookie)).status, 400); // с собой нельзя
  assert.strictEqual((await get(`/api/dm?with=${vera.id}`, anna.cookie)).status, 403); // не друг
  const { room } = await (await get(`/api/dm?with=${boris.id}`, anna.cookie)).json();
  assert.match(room, /^dm-[0-9a-f]{28}$/);
  assert.strictEqual((await (await get(`/api/dm?with=${anna.id}`, boris.cookie)).json()).room, room);

  // В комнату — только вошедшие друзья: без аккаунта, без with, чужой with, не друг — отказ, даже зная имя.
  const open = async (id, cookie, name = room, w = '') => { const r = await fetch(`${base}/events?room=${name}&id=${id}${w}`, { headers: { cookie, 'cf-connecting-ip': ip } }); conns.push(r); return r; };
  assert.strictEqual((await open('x1', '')).status, 401);
  assert.strictEqual((await open('x2', anna.cookie)).status, 403);
  assert.strictEqual((await open('x3', anna.cookie, room, `&with=${vera.id}`)).status, 403);
  assert.strictEqual((await open('x4', vera.cookie, room, `&with=${anna.id}`)).status, 403);
  assert.strictEqual((await open('x5', vera.cookie, room, `&with=${boris.id}`)).status, 403);

  // Аня пишет, пока Бори нет: у Бори непрочитанное, у Ани нет.
  const a = await open('anna-tab', anna.cookie, room, `&with=${boris.id}`);
  assert.strictEqual(a.status, 200);
  const act = (id, cookie, path, body) => fetch(`${base}${path}?room=${room}&id=${id}`, { method: 'POST', headers: { cookie, 'cf-connecting-ip': ip }, body: JSON.stringify(body) });
  assert.strictEqual((await act('anna-tab', anna.cookie, '/chat', { text: 'привет, Боря' })).status, 204);
  assert.strictEqual((await act('anna-tab', vera.cookie, '/chat', { text: 'чужая' })).status, 400); // чужой аккаунт с её id ничего не пишет
  const fb = await (await get('/api/friends', boris.cookie)).json();
  assert.strictEqual(fb.unread, 1);
  assert.deepStrictEqual({ ...fb.friends[0].dm, at: 0 }, { unread: 1, last: 'привет, Боря', mine: false, at: 0 });
  const fa = await (await get('/api/friends', anna.cookie)).json();
  assert.deepStrictEqual({ ...fa.friends[0].dm, at: 0 }, { unread: 0, last: 'привет, Боря', mine: true, at: 0 });

  // Боря заходит: история на месте, непрочитанное обнуляется.
  const b = reader(await open('boris-tab', boris.cookie, room, `&with=${anna.id}`));
  const hist = async () => { for (let m = await b(); ; m = await b()) if (m.type === 'chat') return m; };
  const m = await hist();
  assert.deepStrictEqual([m.text, m.mine, m.name], ['привет, Боря', false, 'dm_anna']);
  assert.strictEqual((await act('boris-tab', boris.cookie, '/seen', { msg: m.id })).status, 204);
  assert.strictEqual((await (await get('/api/friends', boris.cookie)).json()).unread, 0);

  // С другой вкладки (или после перезагрузки) своё сообщение остаётся своим: его видно как моё и можно править.
  const a2 = reader(await open('anna-tab2', anna.cookie, room, `&with=${boris.id}`));
  let own; do own = await a2(); while (own.type !== 'chat');
  assert.deepStrictEqual([own.mine, own.seen], [true, true]);
  assert.strictEqual((await act('anna-tab2', anna.cookie, '/edit', { msg: m.id, text: 'привет, Боря!' })).status, 204);
  assert.strictEqual((await act('boris-tab', boris.cookie, '/edit', { msg: m.id, text: 'чужое' })).status, 400);

  // Фото в личных чатах нельзя (415), голосовое можно.
  const up = (kind, type, id = 'boris-tab', cookie = boris.cookie) => fetch(`${base}/upload?room=${room}&id=${id}&kind=${kind}&dur=3`, { method: 'POST', headers: { 'content-type': type, cookie, 'cf-connecting-ip': ip }, body: Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]) });
  assert.strictEqual((await up('photo', 'image/jpeg')).status, 415);
  assert.strictEqual((await up('voice', 'audio/webm')).status, 204);

  // Смайлик на границе цитаты не режется пополам: половину база не примет, и ответ пропал бы.
  assert.strictEqual((await act('boris-tab', boris.cookie, '/chat', { text: `${'я'.repeat(99)}😀 конец` })).status, 204);
  let long; do long = await hist(); while (!long.text.startsWith('яяя'));
  assert.strictEqual((await act('boris-tab', boris.cookie, '/chat', { text: 'ответ', reply: long.id })).status, 204);
  assert.strictEqual((await hist()).reply.text, 'я'.repeat(99));

  // Голосовые личных чатов хранятся в базе: больше 30 МБ в сутки от одного человека не берём.
  accounts.overDay(`voice:${boris.id}`, 30e6, 30e6 - 5);
  assert.strictEqual((await up('voice', 'audio/webm')).status, 507);
  assert.strictEqual((await up('voice', 'audio/webm', 'anna-tab', anna.cookie)).status, 204);

  // Удалили из друзей: открытый чат закрывается сразу у обоих, заново зайти нельзя.
  const live = await open('boris-tab2', boris.cookie, room, `&with=${anna.id}`);
  const closed = live.text(); // дождётся только закрытого соединения
  await send('/api/friend', { id: boris.id }, anna.cookie, 'DELETE');
  assert.match(await Promise.race([closed, new Promise((ok) => setTimeout(ok, 2000, 'чат остался открытым').unref())]), /привет, Боря!/);
  assert.strictEqual((await act('boris-tab', boris.cookie, '/chat', { text: 'я ещё здесь' })).status, 400);
  assert.strictEqual((await open('anna-late', anna.cookie, room, `&with=${boris.id}`)).status, 403);
  assert.strictEqual((await get(`/api/dm?with=${boris.id}`, anna.cookie)).status, 403);
  void conns;
});

test('переписка в Supabase: переживает перезапуск сервера, правки, голосовое, «прочитано», удаление', async (t) => {
  const [a, b] = [crypto.randomUUID(), crypto.randomUUID()].sort();
  const users = [{ id: a, name: 'Аня', nick: 'anya_s', avatar_v: 0, pass: 's1$x' }, { id: b, name: 'Боря', nick: 'borya_s', avatar_v: 0, pass: 's1$x' }];
  const rows = []; // таблица messages
  let broken = 0; // сколько следующих записей база отклонит
  let writes = 0;
  const fake = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const u = new URL(req.url, 'http://x');
      const q = (k) => u.searchParams.get(k);
      const out = (list) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(list));
      if (u.pathname.endsWith('/users')) return out(users.filter((x) => q('id')?.includes(x.id)));
      if (u.pathname.endsWith('/friends')) return out([{ a: b, b: a, status: 'ok' }]);
      if (u.pathname.endsWith('/stories')) return out([]);
      if (u.pathname.endsWith('/chats')) {
        const m = rows.at(-1);
        const un = (by) => rows.filter((x) => x.author === by && !x.seen).length;
        return out(m ? [{ a: b, b: a, author: m.author, at: m.at, type: m.type, deleted: m.deleted, text: m.text, unread_a: un(a), unread_b: un(b) }] : []);
      }
      assert.ok(u.pathname.endsWith('/messages'), u.pathname);
      if (req.method === 'POST') {
        if (broken > 0) { broken--; return res.writeHead(500).end('{}'); }
        writes++;
        const x = JSON.parse(body);
        assert.deepStrictEqual([x.a, x.b, q('on_conflict')], [a, b, 'a,b,n']);
        const old = rows.find((y) => y.n === x.n);
        old ? Object.assign(old, x) : rows.push({ voice: null, ...x });
        return out([{ n: x.n }]);
      }
      const val = (k) => q(k)?.replace(/^\w+\./, '');
      assert.deepStrictEqual([val('a'), val('b')], [a, b]);
      if (req.method === 'PATCH') {
        const hit = rows.filter((x) => x.author === val('author') && x.n <= Number(val('n')) && !x.seen);
        hit.forEach((x) => Object.assign(x, JSON.parse(body)));
        return out(hit);
      }
      if (q('select') === 'voice') return out(rows.filter((x) => x.n === Number(val('n'))).map(({ voice }) => ({ voice })));
      out([...rows].reverse().map(({ voice, ...x }) => x));
    });
  });
  await new Promise((ok) => fake.listen(0, ok));
  t.after(() => { fake.closeAllConnections(); fake.close(); });
  // Каждый boot — новый процесс сайта: память пустая, база та же.
  const boot = async () => {
    Object.assign(process.env, { SUPABASE_URL: `http://localhost:${fake.address().port}`, SUPABASE_KEY: 'sb_secret_test' });
    const paths = ['./accounts', './social', './reviews', './server'].map((p) => require.resolve(p));
    const kept = paths.map((p) => require.cache[p]);
    paths.forEach((p) => delete require.cache[p]);
    const app = require('./server');
    paths.forEach((p, i) => { if (kept[i]) require.cache[p] = kept[i]; else delete require.cache[p]; });
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_KEY;
    await new Promise((ok) => app.listen(0, ok));
    t.after(() => { app.closeAllConnections(); app.close(); });
    return `http://localhost:${app.address().port}`;
  };
  const cookie = (id) => session(id, 's1$x');
  const until = async (ok) => { for (let i = 0; !ok(); i++) { assert.ok(i < 300, 'база не дождалась записи'); await new Promise((r) => setTimeout(r, 10)); } };
  const enter = async (base, uid, peer, tab) => {
    const headers = { cookie: cookie(uid) };
    const { room } = await (await fetch(`${base}/api/dm?with=${peer}`, { headers })).json();
    const next = reader(await fetch(`${base}/events?room=${room}&id=${tab}&with=${peer}`, { headers }));
    return {
      next: async (type) => { for (;;) { const m = await next(); if (m.type === type) return m; } },
      act: (path, x) => fetch(`${base}${path}?room=${room}&id=${tab}`, { method: 'POST', headers, body: JSON.stringify(x) }),
      upload: (buf) => fetch(`${base}/upload?room=${room}&id=${tab}&kind=voice&dur=3`, { method: 'POST', headers: { ...headers, 'content-type': 'audio/webm' }, body: buf }),
      media: (msg) => fetch(`${base}/media?room=${room}&id=${tab}&msg=${msg}`, { headers }),
      friends: async () => (await (await fetch(`${base}/api/friends`, { headers })).json()),
    };
  };

  const one = await boot();
  const anya = await enter(one, a, b, 'a1');
  broken = 1; // первая запись не удалась — сервер повторит сам
  assert.strictEqual((await anya.act('/chat', { text: 'первое' })).status, 204);
  const m1 = await anya.next('chat');
  assert.strictEqual((await anya.act('/chat', { text: 'второе', reply: m1.id })).status, 204);
  const m2 = await anya.next('chat');
  for (const text of ['раз', 'два', 'три', 'первое, исправлено']) assert.strictEqual((await anya.act('/edit', { msg: m1.id, text })).status, 204);
  assert.strictEqual((await anya.upload(Buffer.from('звук'))).status, 204);
  const m3 = await anya.next('chat');
  assert.ok(m1.id < m2.id && m2.id < m3.id);
  await until(() => rows.length === 3 && rows[1].reply.text === 'первое, исправлено');
  assert.ok(writes <= 5, `${writes} записей`); // сообщение, которое ещё ждёт записи, второй раз в очередь не встаёт
  assert.deepStrictEqual(rows.map((x) => [x.author, x.text, x.edited, x.type, x.dur]), [[a, 'первое, исправлено', true, null, null], [a, 'второе', false, null, null], [a, '', false, 'audio/webm', 3]]);

  // Сервер перезапустился: у Бори три непрочитанных и вся переписка, голосовое играет из базы.
  const two = await boot();
  const borya = await enter(two, b, a, 'b1');
  const list = [await borya.next('chat'), await borya.next('chat'), await borya.next('chat')];
  assert.deepStrictEqual(list.map((m) => [m.id, m.text, m.mine, m.name]), [[m1.id, 'первое, исправлено', false, 'Аня'], [m2.id, 'второе', false, 'Аня'], [m3.id, '', false, 'Аня']]);
  assert.strictEqual(list[1].reply.text, 'первое, исправлено');
  assert.deepStrictEqual(list[2].media, { kind: 'voice', dur: 3 });
  const sound = await borya.media(m3.id);
  assert.strictEqual(sound.headers.get('content-type'), 'audio/webm');
  assert.strictEqual(await sound.text(), 'звук');
  assert.strictEqual((await borya.friends()).unread, 3);
  assert.strictEqual((await borya.act('/seen', { msg: m3.id })).status, 204);
  assert.strictEqual((await borya.act('/react', { msg: m1.id, emoji: '🔥', on: true })).status, 204);
  assert.strictEqual((await borya.act('/delete', { msg: m1.id })).status, 400); // чужое не удалить
  await until(() => rows.every((x) => x.seen) && rows[0].reacts['🔥']);
  assert.strictEqual(Buffer.from(rows[2].voice, 'base64').toString(), 'звук'); // правки и отметки запись не стирают

  // Ещё перезапуск: список чатов берётся из базы, не заходя в чат; Аня видит «прочитано» и реакцию, удаляет своё — в базе не остаётся ни текста, ни звука.
  const three = await boot();
  const seen = await (await fetch(`${three}/api/friends`, { headers: { cookie: cookie(a) } })).json();
  assert.deepStrictEqual({ ...seen.friends[0].dm, at: 0 }, { unread: 0, last: '🎤 Голосовое', mine: true, at: 0 });
  const again = await enter(three, a, b, 'a2');
  const h1 = await again.next('chat');
  assert.deepStrictEqual([h1.mine, h1.seen, h1.edited, h1.reacts], [true, true, true, [{ emoji: '🔥', n: 1, mine: false }]]);
  assert.strictEqual((await again.act('/delete', { msg: m1.id })).status, 204);
  assert.strictEqual((await again.act('/delete', { msg: m3.id })).status, 204);
  assert.strictEqual((await again.media(m3.id)).status, 404);
  await until(() => rows[0].deleted && rows[2].deleted);
  assert.deepStrictEqual([rows[0].text, rows[1].reply.text, rows[2].voice], ['', '', null]);
});

test('трафик: один человек не потратит за сутки месячный запас сайта', async (t) => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => (String(url).startsWith('https://archive.org/download/')
    ? new Response(new ReadableStream({ pull(c) { c.enqueue(new Uint8Array(65536)); } })) // фильм без конца
    : realFetch(url, opts));
  await new Promise((ok) => server.listen(0, ok));
  t.after(() => { globalThis.fetch = realFetch; server.closeAllConnections(); server.close(); });
  const get = (path, ip) => fetch(`http://localhost:${server.address().port}${path}`, { headers: ip ? { 'cf-connecting-ip': ip } : {}, signal: AbortSignal.timeout(5000) });
  const film = '/video?id=film-1&file=a.mp4';

  accounts.overDay('film:10.6.6.1', 3e9, 3e9 - 1e6); // почти 3 ГБ уже посмотрел
  let got = 0;
  try { for await (const c of (await get(film, '10.6.6.1')).body) got += c.length; } catch {} // сервер обрывает фильм
  assert.ok(got > 0 && got < 10e6, String(got));
  assert.strictEqual((await get(film, '10.6.6.1')).status, 429);
  assert.strictEqual((await get('/', '10.6.6.1')).status, 200); // сайт и чат остаются

  accounts.overDay('out:10.6.6.2', 500e6, 500e6 - 1000);
  await (await get('/', '10.6.6.2')).text();
  assert.strictEqual((await get('/', '10.6.6.2')).status, 429);
  assert.strictEqual((await get('/', '10.6.6.3')).status, 200);
  assert.strictEqual((await get('/')).status, 200); // проверки самого Render приходят без адреса зрителя
});
