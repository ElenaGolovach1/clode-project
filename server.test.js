const test = require('node:test');
const assert = require('node:assert');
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

test('синхронизация: второй получает действие, новичок получает текущее состояние', async () => {
  await new Promise((ok) => server.listen(0, ok));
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

  server.closeAllConnections();
  server.close();
});
