// Синхронизация в настоящем браузере: два эмулированных телефона в одной комнате.
// Запуск: npm run test:e2e (один раз до этого: npm install && npx playwright install chromium)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, devices } = require('playwright');
const server = require('../server');

const video = fs.readFileSync(path.join(__dirname, 'video.webm'));
// «archive.org» отдаёт фильм по частям (Range): без этого браузер не умеет перематывать.
const archive = (url, range) => {
  if (url.endsWith('/nope.mp4')) return new Response('', { status: 404 });
  const m = /bytes=(\d+)-(\d*)/.exec(range || '');
  const start = m ? +m[1] : 0;
  const end = m && m[2] ? +m[2] : video.length - 1;
  return new Response(video.subarray(start, end + 1), {
    status: m ? 206 : 200,
    headers: { 'content-length': end - start + 1, ...(m && { 'content-range': `bytes ${start}-${end}/${video.length}` }) },
  });
};
const FILM = '/video?id=film-1&file=video.webm'; // фильм идёт через наш сервер, как у людей

const listen = (s) => new Promise((ok) => s.listen(0, () => ok(`http://localhost:${s.address().port}`)));
const state = (p) => p.evaluate(() => {
  const v = document.getElementById('v');
  return { paused: v.paused, t: v.currentTime };
});
const near = (a, b, d) => assert.ok(Math.abs(a - b) < d, `расхождение ${a.toFixed(1)} и ${b.toFixed(1)}`);

test('два телефона смотрят синхронно', async (t) => {
  const app = await listen(server);
  // Название и сам фильм сервер берёт у archive.org — подменяем только эти запросы сервера, с самого начала:
  // иначе настоящий ответ «такого нет» запомнится раньше подмены.
  const realFetch = globalThis.fetch;
  Object.assign(process.env, { TELEGRAM_BOT_TOKEN: '123:TEST', TELEGRAM_WEBHOOK_SECRET: 'test-secret', PUBLIC_URL: 'https://hiki.test', TELEGRAM_ADMIN_ID: '42' });
  const tgSent = []; // что бот «отправил» людям
  globalThis.fetch = (url, opts) => {
    if (/^https:\/\/api\.telegram\.org\/bot123:TEST\//.test(String(url))) { // «Telegram»: бот на месте, сообщения людям никуда не уходят
      if (String(url).endsWith('/sendMessage')) tgSent.push(JSON.parse(opts.body).text);
      return Promise.resolve(Response.json({ ok: true, result: String(url).endsWith('/getMe') ? { username: 'hiki_test_bot' } : true }));
    }
    if (String(url).startsWith('https://archive.org/download/')) return Promise.resolve(archive(String(url), opts.headers.range));
    return /archive\.org\/metadata\/film-1\/metadata\/title$/.test(String(url))
      ? Promise.resolve(Response.json({ result: 'Nosferatu' })) : realFetch(url, opts);
  };
  // Ненастоящий микрофон: для проверки голосовых.
  const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_WEBHOOK_SECRET', 'PUBLIC_URL', 'TELEGRAM_ADMIN_ID']) delete process.env[k];
    await browser.close();
    server.closeAllConnections();
    server.close();
  });

  let ipN = 0;
  const phone = async (name) => {
    const page = await (await browser.newContext(devices[name] || { viewport: { width: 1280, height: 800 } })).newPage(); // не телефон — компьютер
    // Лимиты считаются на адрес: у каждого «телефона» теста свой адрес, как у разных людей.
    await page.route('**/api/{tg/start,login,register}', (r) => r.continue({ headers: { ...r.request().headers(), 'cf-connecting-ip': `10.9.${++ipN >> 8}.${ipN & 255}` } }));
    return page;
  };
  // Человек в Telegram: открыл ссылку бота со страницы, нажал «Старт» и «Поделиться номером».
  let tgUser = 0;
  const tgShare = async (p, phoneNumber) => {
    await p.waitForSelector('#tgLink[aria-disabled=false]');
    const token = new URL(await p.getAttribute('#tgLink', 'href')).searchParams.get('start');
    const id = ++tgUser;
    const hook = (message) => realFetch(`${app}/api/tg/hook`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': 'test-secret' }, body: JSON.stringify({ message: { from: { id }, chat: { id }, ...message } }) });
    await hook({ text: `/start ${token}` });
    await hook({ contact: { phone_number: phoneNumber.slice(1), user_id: id } });
  };
  // Вкладки: у вошедшего — нажатием на значок; гостю вкладок не показывают, поэтому переключаем разделы напрямую.
  const tab = async (p, name) => ((await p.isVisible('#tabs')) ? p.click(`#tabs [data-go=${name}]`) : p.evaluate((n) => window.tab(n), name));
  // Смотреть можно только с аккаунтом. Окно регистрации могло уже открыться само (нажали кнопку комнаты без входа).
  // Логины тестов превращаем в номера телефонов: один и тот же логин (в любом регистре) — всегда один номер.
  const tel = (s) => '+7' + String([...s.toLowerCase()].reduce((h, c) => (h * 31 + c.charCodeAt(0)) % 1e9, 7)).padStart(9, '0') + '0';
  const signUp = async (p, login, name = login, nick = `n_${login}`) => {
    await p.evaluate((n) => { document.getElementById('name').value = n; }, name);
    if (!(await p.isVisible('#auth'))) await p.locator('[data-auth=register]:visible, [data-open=register]').first().click();
    await tgShare(p, tel(login));
    await p.waitForSelector('#tgState.ok');
    await p.fill('#aNick', nick);
    await p.fill('#aPass', 'long-password');
    await p.click('#authGo');
    await p.click('#codeDone');
  };
  const logIn = async (p, login, pass = 'long-password', nick = `n_${login}`) => {
    if (!(await p.isVisible('#auth'))) await p.locator('[data-auth=login]:visible, [data-open=login]').first().click();
    else await p.click('#authSwitch'); // открылась регистрация — переключаемся на вход
    await p.fill('#aLogin', nick); // вход по нику
    await p.fill('#aPass', pass);
    await p.click('#authGo');
  };
  // Последнее сообщение целиком между верхом чата и полем ввода, а поле ввода — на экране.
  const seesLast = (p) => p.waitForFunction(() => {
    const box = (e) => e.getBoundingClientRect();
    const last = box([...document.querySelectorAll('#chat .line')].at(-1));
    return last.top >= box(document.getElementById('chat')).top && last.bottom <= box(document.getElementById('say')).top && box(document.getElementById('say')).bottom <= innerHeight;
  });
  // YouTube отсюда недоступен: вместо его скрипта и картинок — наши (поддельный плеер в e2e/youtube.js).
  const tubePhone = async (device, login, name) => {
    const p = await phone(device);
    await p.route('https://www.youtube.com/iframe_api', (r) => r.fulfill({ contentType: 'text/javascript', path: path.join(__dirname, 'youtube.js') }));
    await p.route('https://i.ytimg.com/**', (r) => r.fulfill({ contentType: 'image/png', path: path.join(__dirname, '..', 'public', 'icon-192.png') }));
    await p.goto(app);
    await signUp(p, login, name);
    return p;
  };
  const tube = async (p, fn, arg) => { // выполнить в окошке с плеером, когда он готов
    await p.waitForFunction(() => document.querySelector('#stage iframe')?.film);
    return (await (await p.$('#stage iframe')).contentFrame()).evaluate(fn, arg);
  };
  const tubeLook = (p) => tube(p, () => ({ state: fake.state, t: fake.getCurrentTime() }));
  const tubeTogether = async (a, b, d = 2) => { // оба играют одно и то же место
    const [x, y] = [await tubeLook(a), await tubeLook(b)];
    assert.deepStrictEqual([x.state, y.state], [1, 1]);
    near(x.t, y.t, d);
    return x.t;
  };
  const tubeEnter = async (p, room, setup = () => {}) => { await p.goto(`${app}/?room=${room}`); await p.evaluate(setup); await p.click('#go'); };
  const tubePair = async (room, ...people) => { // два телефона в комнате, где уже открыт ролик
    const [a, b] = [await tubePhone('Galaxy S9+', ...people[0]), await tubePhone('iPhone 13', ...people[1])];
    await tubeEnter(a, room);
    await tubeEnter(b, room);
    await b.waitForFunction(() => document.getElementById('status').textContent.includes('2'));
    await a.fill('#q', 'https://youtu.be/dQw4w9WgXcQ'); // ссылку понимает и поиск в комнате
    await tube(b, () => 0);
    return [a, b];
  };
  const galaxy = await phone('Galaxy S9+');
  const iphone = await phone('iPhone 13');
  // Как настоящий iPhone: сам запустить видео не может, пока человек не нажмёт ▶.
  await iphone.addInitScript(() => {
    const play = HTMLMediaElement.prototype.play;
    window.blockPlay = true;
    HTMLMediaElement.prototype.play = function () {
      return window.blockPlay ? Promise.reject(new DOMException('', 'NotAllowedError')) : play.call(this);
    };
  });

  for (const [p, name, login] of [[galaxy, 'Аня', 'anya'], [iphone, 'Боря', 'borya']]) {
    await p.goto(`${app}/?room=e2e`);
    assert.ok(await p.isHidden('#tabRooms')); // по приглашению — без вкладки «Комнаты»
    await p.waitForSelector('#inviteAuth [data-auth=register]'); // сначала регистрация и вход
    assert.ok(await p.isHidden('#go'));
    await signUp(p, login, name);
    await p.click('#go');
  }
  await iphone.waitForFunction(() => document.getElementById('status').textContent.includes('2'));
  await galaxy.evaluate((u) => shareUrl(u), FILM);
  await iphone.waitForFunction(() => document.getElementById('v').readyState > 0);

  await t.test('установка на телефон: на Android окно установки, на iPhone кнопки нет, без сети открывается сохранённая страница', async () => {
    const android = await phone('Galaxy S9+');
    await android.goto(app);
    assert.ok(await android.isHidden('#installBox')); // пока браузер не разрешил установку, кнопки нет
    await android.evaluate(() => {
      const e = new Event('beforeinstallprompt', { cancelable: true }); // так Chrome сообщает, что сайт можно установить
      e.prompt = () => { window.prompted = true; };
      e.userChoice = Promise.resolve({ outcome: 'accepted' });
      dispatchEvent(e);
    });
    await android.click('#install');
    await android.waitForFunction(() => window.prompted && document.getElementById('installBox').hidden);

    // Service worker сохранил страницу: без интернета она открывается, а не показывает ошибку браузера.
    await android.evaluate(() => navigator.serviceWorker.ready);
    await android.context().setOffline(true);
    await android.reload();
    assert.match(await android.textContent('h1'), /HiKi/);
    await android.context().close();

    const ios = await phone('iPhone 13');
    await ios.goto(app);
    assert.ok(await ios.isHidden('#installBox')); // на iPhone системного окна установки нет, а подсказок мы не показываем
    await ios.context().close();
  });

  await t.test('страница не шире экрана телефона', async () => {
    for (const p of [galaxy, iphone]) {
      const [content, screen] = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
      assert.ok(content <= screen, `страница ${content}px шире экрана ${screen}px`);
    }
  });

  await t.test('iPhone нажал ▶ позже: он догоняет, а не отматывает второго назад', async () => {
    await galaxy.evaluate(() => document.getElementById('v').play());
    await iphone.waitForTimeout(2500);
    const before = (await state(galaxy)).t;
    await iphone.evaluate(() => {
      window.blockPlay = false;
      document.getElementById('v').play(); // нажатие ▶
    });
    await iphone.waitForTimeout(1000);
    const g = await state(galaxy);
    const i = await state(iphone);
    assert.ok(g.t >= before, `Galaxy отмотало назад: ${before.toFixed(1)} → ${g.t.toFixed(1)}`);
    assert.strictEqual(i.paused, false);
    near(g.t, i.t, 1);
  });

  await t.test('телефон, отставший из-за подгрузки, подтягивается сам', async () => {
    await iphone.evaluate(() => { document.getElementById('v').playbackRate = 0.5; }); // отстаёт на 0,5 с каждую секунду
    await iphone.waitForTimeout(10000); // без подтягивания отстал бы на 5 с
    near((await state(galaxy)).t, (await state(iphone)).t, 3);
    await iphone.evaluate(() => { document.getElementById('v').playbackRate = 1; });
  });

  await t.test('перемотка и пауза повторяются у второго', async () => {
    await galaxy.evaluate(() => { document.getElementById('v').currentTime = 60; });
    await iphone.waitForTimeout(1500);
    const i = await state(iphone);
    assert.ok(i.t > 59, `iPhone не перемотал: ${i.t.toFixed(1)}`);
    near((await state(galaxy)).t, i.t, 1);

    await iphone.evaluate(() => document.getElementById('v').pause());
    await galaxy.waitForTimeout(1000);
    assert.strictEqual((await state(galaxy)).paused, true);
  });

  await t.test('чат: сообщение видят оба, HTML в нём не выполняется', async () => {
    const evil = '<img src=x onerror="window.pwned=1">привет';
    await galaxy.fill('#text', evil);
    await galaxy.click('#send');
    await iphone.waitForSelector('#chat .msg');
    assert.strictEqual(await iphone.textContent('#chat .msg .text'), evil);
    assert.strictEqual(await iphone.textContent('#chat .msg b'), 'Аня');
    assert.strictEqual(await iphone.textContent('#chat .line .ava.on'), 'А'); // аватарка с зелёной точкой «в сети»
    assert.strictEqual(await iphone.evaluate(() => window.pwned), undefined);
    await galaxy.waitForSelector('#chat .msg.mine');
    assert.strictEqual(await galaxy.inputValue('#text'), ''); // поле очистилось после отправки
  });

  await t.test('клавиатура в комнате: фильм сверху, последнее сообщение над полем ввода; закрыли — страница на прежнем месте', async () => {
    const full = galaxy.viewportSize();
    await galaxy.tap('#text');
    const y = await galaxy.evaluate(() => scrollY);
    await galaxy.setViewportSize({ width: full.width, height: Math.round(full.height * 0.55) });
    await galaxy.waitForSelector('body.im.keys');
    await seesLast(galaxy);
    const film = await galaxy.locator('#v').boundingBox();
    assert.ok(film.y >= 0 && film.height > 60, JSON.stringify(film));
    assert.ok(await galaxy.isHidden('#filmCard'));
    await galaxy.setViewportSize(full);
    await galaxy.waitForSelector('body:not(.im)');
    assert.ok(Math.abs(await galaxy.evaluate(() => scrollY) - y) < 300);
    assert.ok(await galaxy.isVisible('#filmCard'));
  });

  await t.test('двойное нажатие «Отправить»: одно сообщение и никакой записи голосового', async () => {
    await galaxy.fill('#text', 'один раз');
    await galaxy.dblclick('#send');
    await iphone.locator('#chat .text', { hasText: 'один раз' }).first().waitFor();
    await galaxy.waitForTimeout(400);
    assert.strictEqual(await iphone.locator('#chat .text', { hasText: 'один раз' }).count(), 1);
    assert.ok(await galaxy.isHidden('#recBox')); // второе касание попало в 🎤, но запись не началась
  });

  await t.test('«печатает…»: второй видит анимацию, после отправки она пропадает', async () => {
    await galaxy.locator('#text').pressSequentially('прив');
    await iphone.waitForSelector('#typing:not([hidden])');
    assert.strictEqual(await iphone.textContent('#typing'), 'Аня печатает');
    assert.ok(await galaxy.isHidden('#typing')); // сам себе «печатает» не показывает
    await galaxy.click('#send');
    await iphone.waitForSelector('#typing', { state: 'hidden' });
  });

  await t.test('смайлики и реакции', async () => {
    // Анимации Noto подменяем своей (настоящие сервер берёт у Google, это проверяет server.test.js).
    const lottieJson = fs.readFileSync(path.join(__dirname, 'emoji.json'));
    for (const p of [galaxy, iphone]) await p.route(/\/emoji\/1f37f\.json$/, (r) => r.fulfill({ body: lottieJson, contentType: 'application/json' }));
    await galaxy.fill('#text', '🍿'); // с клавиатуры телефона: своей кнопки смайликов нет
    await galaxy.click('#send');
    await iphone.waitForSelector('#chat .msg.big:has-text("🍿")'); // одни смайлики показываются крупно
    // Один смайлик — крупная покадровая анимация, как в Telegram; нажал — у второго разлетается «взрыв».
    await iphone.waitForSelector('#chat .line:last-child .msg.big .sticker1 .emo canvas');
    assert.ok(await iphone.evaluate(() => document.querySelector('#chat .line:last-child .emo').anim.isPaused === false || document.querySelector('#chat .line:last-child .emo').anim.currentFrame > 0)); // новый смайлик играет
    await iphone.click('#chat .line:last-child .msg.big .text');
    await galaxy.waitForSelector('.particle');
    assert.ok(await iphone.locator('.particle').count()); // и у того, кто нажал
    const last = iphone.locator('#chat .line').last();
    await last.locator('.addReact').click();
    await iphone.click('#menu button:has-text("🔥")');
    const chip = galaxy.locator('#chat .line').last().locator('.react');
    await chip.waitFor();
    assert.strictEqual(await chip.textContent(), '🔥');
    assert.strictEqual(await chip.getAttribute('aria-pressed'), 'false'); // поставил не он
    await chip.click(); // присоединился к реакции
    await galaxy.waitForFunction(() => document.querySelector('#chat .line:last-child .react')?.textContent === '🔥 2');
    assert.ok(await galaxy.locator('#chat .line:last-child .react.bump').count()); // счётчик вырос — реакция подпрыгнула
    await iphone.locator('#chat .line').last().locator('.react').click(); // iPhone снимает свою
    await galaxy.waitForFunction(() => document.querySelector('#chat .line:last-child .react')?.textContent === '🔥');
    assert.strictEqual(await chip.getAttribute('aria-pressed'), 'true');
    assert.strictEqual(await iphone.locator('#chat .line').last().locator('.ava.on').count(), 1); // после перерисовки всё ещё «в сети»
  });

  await t.test('как в мессенджерах: ответ, «прочитано», изменение, удаление', async () => {
    await galaxy.fill('#text', 'Кто главный злодей?');
    await galaxy.click('#send');
    const asked = iphone.locator('#chat .line', { has: iphone.locator('.text', { hasText: 'Кто главный злодей?' }) });
    const id = await asked.getAttribute('data-id');
    await asked.locator('.msg').click(); // нажатие на сообщение открывает меню
    assert.ok(await iphone.isHidden('#menu [data-act=edit]')); // чужое менять нельзя
    for (const act of ['report', 'kick']) assert.ok(await iphone.isHidden(`#menu [data-act=${act}]`), act); // комната по приглашению: тут все свои
    assert.strictEqual(await iphone.locator('#people button').count(), 0);
    await iphone.click('#menu [data-act=reply]');
    assert.match(await iphone.textContent('#composeBox'), /Ответ: Аня\s*Кто главный злодей\?/);
    await iphone.fill('#text', 'Граф Орлок');
    await iphone.click('#send');
    await galaxy.locator('#chat .line').last().locator('.quote:has-text("Кто главный злодей?")').waitFor();
    await iphone.waitForSelector('#composeBox', { state: 'hidden' });
    await iphone.locator('#chat .line').last().locator('.tick.seen').waitFor(); // Аня видела ответ: ✓✓

    const mine = galaxy.locator(`#chat .line[data-id="${id}"]`);
    await mine.locator('.addReact').click();
    await galaxy.click('#menu [data-act=edit]');
    assert.strictEqual(await galaxy.inputValue('#text'), 'Кто главный злодей?');
    await galaxy.fill('#text', 'Кто злодей?');
    await galaxy.click('#send');
    await iphone.locator(`#chat .line[data-id="${id}"] .meta:has-text("изм.")`).waitFor();
    await iphone.locator('#chat .line').last().locator('.quote:has-text("Кто злодей?")').waitFor(); // цитата тоже поменялась

    galaxy.once('dialog', (d) => d.accept());
    await mine.locator('.addReact').click();
    await galaxy.click('#menu [data-act=delete]');
    await iphone.locator(`#chat .line[data-id="${id}"] .msg.deleted`).waitFor();
    await iphone.locator('#chat .line').last().locator('.quote:has-text("Сообщение удалено")').waitFor();
    assert.strictEqual(await iphone.locator(`#chat .line[data-id="${id}"] .addReact`).count(), 0);
  });

  await t.test('фото и голосовые', async () => {
    // Большое фото на телефоне уменьшается до 1280 px и приходит второму; по нажатию открывается на весь экран.
    const png = await galaxy.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 2000;
      c.height = 1000;
      const g = c.getContext('2d');
      g.fillStyle = '#a855f7';
      g.fillRect(0, 0, 2000, 1000);
      return c.toDataURL('image/png').split(',')[1];
    });
    await galaxy.setInputFiles('#photoInput', { name: 'big.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    const img = iphone.locator('#chat .line').last().locator('img.photo');
    await img.waitFor();
    await iphone.waitForFunction((i) => i.naturalWidth > 0, await img.elementHandle());
    assert.strictEqual(await img.evaluate((i) => i.naturalWidth), 1280);
    await img.click();
    assert.ok(await iphone.isVisible('#viewer img'));
    await iphone.click('#viewer');
    assert.ok(await iphone.isHidden('#viewer'));

    // Голосовое: при пустом поле вместо «Отправить» — микрофон; нажал — пишет, нажал ещё раз — отправил.
    assert.ok(await galaxy.isHidden('#send'));
    await galaxy.waitForTimeout(800); // 🎤 сразу после отправки текста считается вторым касанием двойного нажатия
    await galaxy.click('#mic');
    await galaxy.waitForSelector('#recBox:not([hidden])');
    await galaxy.waitForTimeout(1500);
    await galaxy.click('#mic');
    const voice = iphone.locator('#chat .line').last().locator('.voice');
    await voice.waitFor();
    assert.match(await voice.locator('.dur').textContent(), /^0:0[12]$/);
    await voice.locator('.play').click(); // Playwright ждёт, пока кнопка станет активной (файл загрузился)
    await iphone.waitForFunction((v) => v.querySelector('.play').textContent === '⏸' || parseFloat(v.querySelector('.bar i').style.width) > 0, await voice.elementHandle());
    assert.ok(await galaxy.isHidden('#recBox'));
    await galaxy.fill('#text', 'а');
    assert.ok(await galaxy.isVisible('#send')); // есть текст — снова «Отправить»
    await galaxy.fill('#text', '');
  });

  await t.test('по ссылке-приглашению входит и третий, все видят друг друга', async () => {
    const third = await phone('iPhone 13');
    await third.goto(`${app}/?room=e2e`);
    await logIn(third, 'anya'); // тот же аккаунт с другого телефона — отдельный зритель
    await third.click('#go');
    await iphone.waitForFunction(() => document.getElementById('status').textContent.includes('в комнате 3'));
    assert.strictEqual(await iphone.locator('#people .person').count(), 3);
    await third.context().close();
    await iphone.waitForFunction(() => document.getElementById('status').textContent.includes('в комнате 2'));
  });

  await t.test('аккаунт: регистрация, фото-аватарка видна второму, после перезагрузки вход сохраняется', async () => {
    const host = await phone('Galaxy S9+');
    await host.goto(app);
    // Без аккаунта нет ни поиска, ни вкладок со значками.
    await host.waitForSelector('#browse');
    assert.ok(await host.isHidden('#homeFind'));
    assert.ok(await host.isHidden('#tabs'));
    await host.click('[data-open=register]');
    await host.evaluate(() => { document.getElementById('name').value = 'mila'; });
    await host.fill('#aNick', 'mila_m');
    await host.fill('#aPass', 'long-password');
    await host.click('#authGo'); // номер ещё не подтверждён в Telegram
    await host.waitForFunction(() => /не подтверждён/.test(document.getElementById('authMsg').textContent));
    await tgShare(host, '+7 (999) 111-22-33'.replace(/[^\d+]/g, ''));
    await host.waitForFunction(() => /\+79991112233 подтверждён/.test(document.getElementById('tgState').textContent));
    await host.fill('#aPass', '123');
    await host.click('#authGo');
    await host.waitForFunction(() => /от 8/.test(document.getElementById('authMsg').textContent));
    await host.fill('#aPass', '12345678'); // слабый: рогатка выбрасывает пароль, запрос не уходит
    await host.click('#authGo');
    await host.waitForFunction(() => /одни цифры/.test(document.getElementById('authMsg').textContent));
    await host.waitForFunction(() => document.getElementById('aPass').value === ''); // поле очистилось
    assert.ok(await host.isHidden('#codeView'));
    await host.fill('#aPass', 'long-password');
    assert.strictEqual(await host.getAttribute('#sling', 'class'), 'ok'); // сильный пароль: резинка зелёная
    for (const pass of ['абв123', '', 'x'.repeat(128), 'long-password']) { // точек в поле столько же, сколько знаков
      await host.fill('#aPass', pass);
      assert.strictEqual(await host.locator('#slBall circle').count(), pass.length);
    }
    // Прогибается нижняя линия самого поля: точки в середине ниже крайней левой и стоят там же, где родные знаки (иначе курсор был бы мимо).
    const bendOf = () => host.evaluate(() => {
      const box = (e) => e.getBoundingClientRect();
      const [field, line] = ['aPass', 'slBand'].map((id) => box(document.getElementById(id)));
      const dots = [...document.querySelectorAll('#slBall > *')].map(box);
      const mid = (d) => d.left + d.width / 2;
      const probe = document.getElementById('aPass').cloneNode();
      probe.value = 'x'.repeat(100);
      probe.style.cssText += 'width:20px;padding:0;border:0';
      document.getElementById('aPass').after(probe);
      const step = probe.scrollWidth / 100;
      probe.remove();
      return { left: line.left - field.left, right: field.right - line.right, sag: line.height, first: dots[0].top, last: dots.at(-1).top, drift: mid(dots[1]) - mid(dots[0]) - step };
    });
    const bend = await bendOf();
    assert.ok(Math.abs(bend.left) < 8 && Math.abs(bend.right) < 8 && bend.sag > 12, `линия не на поле: ${JSON.stringify(bend)}`);
    assert.ok(bend.last > bend.first + 5 && Math.abs(bend.drift) < 0.1, `точки не вдоль линии: ${JSON.stringify(bend)}`);
    await host.fill('#aPass', '');
    await host.locator('#aPass').pressSequentially('ab'); // телефон: последний знак видно около секунды, потом точка
    assert.strictEqual(await host.textContent('#slBall'), 'b');
    await host.waitForFunction(() => document.querySelectorAll('#slBall circle').length === 2);
    // «Глаз» показывает пароль буквами вдоль той же линии; второе нажатие прячет, курсор остаётся в поле на своём месте.
    await host.fill('#aPass', 'iW-Кино8');
    await host.evaluate(() => document.getElementById('aPass').setSelectionRange(3, 3));
    await host.click('#passEye');
    assert.deepStrictEqual(await host.evaluate(() => { const a = document.getElementById('aPass'); return [a.type, document.getElementById('slBall').textContent, a.selectionStart, document.activeElement === a]; }), ['text', 'iW-Кино8', 3, true]);
    assert.strictEqual(await host.getAttribute('#passEye', 'aria-pressed'), 'true');
    const letters = await bendOf();
    assert.ok(letters.last > letters.first + 5 && Math.abs(letters.drift) < 0.6, `буквы не там, где курсор: ${JSON.stringify(letters)}`);
    await host.click('#passEye');
    assert.strictEqual(await host.getAttribute('#aPass', 'type'), 'password');
    assert.strictEqual(await host.locator('#slBall circle').count(), 8);
    await host.click('#passEye'); // показанный пароль при отправке прячется сам
    await host.fill('#aPass', 'long-password');
    await host.click('#authGo');
    await host.waitForSelector('#codeView:not([hidden])'); // код восстановления показывается один раз
    assert.strictEqual(await host.getAttribute('#aPass', 'type'), 'password');
    const code = await host.textContent('#codeOut');
    assert.match(code, /^\w{4}-\w{4}-\w{4}-\w{4}$/);
    await host.keyboard.press('Escape');
    await host.keyboard.press('Escape'); // Chrome на второе Esc закрывает окно — оно должно открыться снова
    await host.waitForTimeout(100);
    assert.ok(await host.isVisible('#codeView')); // случайно не закрыть
    await host.click('#codeDone');
    assert.ok(await host.isHidden('#auth'));
    await host.waitForSelector('#tabs'); // после регистрации появились и вкладки, и поиск
    assert.ok(await host.isVisible('#homeFind'));
    await tab(host, 'me');
    await host.waitForSelector('#meBox:not([hidden])');
    assert.strictEqual(await host.textContent('#meLogin'), 'mila_m'); // шапка профиля показывает ник, а не телефон
    assert.ok(!(await host.textContent('#meBox')).includes('+7'));
    await host.click('#editBtn'); // карандаш: имя, ник и фото
    assert.strictEqual(await host.inputValue('#editName'), 'mila');
    assert.strictEqual(await host.inputValue('#nick'), 'mila_m');
    await host.keyboard.press('Escape');

    // На один номер один аккаунт: занятый номер видно сразу, как только поделились им в Telegram; забытый пароль меняется по коду.
    const other = await phone('iPhone 13');
    await other.goto(app);
    await other.click('[data-open=register]');
    await tgShare(other, '+79991112233'); // тот же номер
    await other.waitForFunction(() => /уже зарегистрирован/.test(document.getElementById('tgState').textContent));
    await other.click('#authSwitch');
    await other.click('#authForgot');
    await other.fill('#aLogin', 'Mila_M'); // логин — ник, регистр не важен
    await other.fill('#aCode', code.toLowerCase());
    await other.fill('#aPass', 'brand-new-pass');
    await other.click('#authGo');
    await other.waitForSelector('#codeView:not([hidden])');
    assert.match(await other.textContent('#codeTitle'), /Пароль изменён/);
    assert.notStrictEqual(await other.textContent('#codeOut'), code);
    await other.click('#codeDone');
    await tab(other, 'me');
    assert.strictEqual(await other.textContent('#meLogin'), 'mila_m');
    await other.context().close();
    // Новый пароль отменяет старый вход: первый телефон сам показывает экран входа.
    await tab(host, 'chats');
    await host.waitForFunction(() => document.body.classList.contains('guest'));
    await logIn(host, 'mila', 'brand-new-pass', 'mila_m');
    await host.waitForSelector('#tabs');
    await tab(host, 'me');

    // Фото 1200×800 обрезается в квадрат 256 px из середины.
    const png = await host.evaluate(() => {
      const c = document.createElement('canvas');
      c.width = 1200;
      c.height = 800;
      const g = c.getContext('2d');
      g.fillStyle = '#ef4444';
      g.fillRect(0, 0, 1200, 800);
      return c.toDataURL('image/png').split(',')[1];
    });
    await host.setInputFiles('#avaInput', { name: 'me.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await host.waitForSelector('#meAva.photo');
    await host.waitForSelector('#tabAva.photo'); // и во вкладке «Профиль», как в Инстаграме
    const url = await host.evaluate(() => document.getElementById('meAva').style.backgroundImage.slice(5, -2));
    const size = await host.evaluate(async (u) => { const i = new Image(); i.src = u; await i.decode(); return [i.naturalWidth, i.naturalHeight]; }, url);
    assert.deepStrictEqual(size, [256, 256]);

    await host.reload();
    await tab(host, 'me');
    await host.waitForSelector('#meBox:not([hidden])'); // cookie: вход сохранился
    await tab(host, 'rooms');
    await host.fill('#title', 'Кино с Милой');
    await host.click('#newPublic');
    const guest = await phone('iPhone 13');
    await guest.goto(app);
    await tab(guest, 'me');
    assert.ok(await guest.isVisible('#authLinks'));
    await tab(guest, 'rooms');
    await guest.click('#publicRooms .pick:has-text("Кино с Милой")'); // без входа — окно регистрации, после входа сразу в комнату
    await logIn(guest, 'borya');
    await guest.waitForSelector('#people .ava.photo');
    assert.match(await guest.textContent('#people'), /mila/);
    await host.context().close();
    await guest.context().close();
  });

  await t.test('ник: при регистрации обязателен и уникален; старому аккаунту без ника предлагают выбрать', async () => {
    const p = await phone('Galaxy S9+');
    await p.goto(app);
    await signUp(p, 'nk_one', 'Нина', 'nina_k');

    // Другой человек: без ника и с чужим ником (регистр не важен) — понятные ошибки, а номер заново подтверждать не надо.
    const q = await phone('Galaxy S9+');
    await q.goto(app);
    await q.evaluate(() => { document.getElementById('name').value = 'Нил'; });
    await q.locator('[data-auth=register]:visible, [data-open=register]').first().click();
    await tgShare(q, tel('nk_two'));
    await q.waitForSelector('#tgState.ok');
    await q.fill('#aPass', 'long-password');
    const msg = (page, id) => page.waitForFunction((i) => { const e = document.getElementById(i); return !e.hidden && e.textContent; }, id).then((h) => h.jsonValue());
    await q.click('#authGo');
    assert.match(await msg(q, 'authMsg'), /ник/i);
    await q.fill('#aNick', 'NINA_K');
    await q.click('#authGo');
    await q.waitForFunction(() => /занят/.test(document.getElementById('authMsg').textContent));
    assert.strictEqual(await q.getAttribute('#aNick', 'aria-invalid'), 'true');
    await q.fill('#aNick', 'nil_k');
    await q.click('#authGo');
    await q.click('#codeDone');

    // Старый аккаунт без ника (подменяем ответ /api/me): окно не закрывается, пока ник не выбран.
    await q.route('**/api/me', async (route) => {
      const r = await route.fetch();
      const d = await r.json();
      if (d.user) d.user.nick = null;
      await route.fulfill({ response: r, json: d });
    });
    await q.reload();
    await q.waitForSelector('#nickGate[open]');
    await q.keyboard.press('Escape');
    await q.keyboard.press('Escape');
    await q.waitForSelector('#nickGate[open]');
    await q.fill('#gNick', 'nina_k');
    await q.click('#gGo');
    assert.match(await msg(q, 'gMsg'), /занят/);
    await q.fill('#gNick', 'nil_k2');
    await q.click('#gGo');
    await q.waitForSelector('#nickGate:not([open])', { state: 'attached' });
    await tab(q, 'me');
    await q.waitForFunction(() => document.getElementById('nick').value === 'nil_k2');
  });

  await t.test('вкладки: подсветка едет к нажатой, экран въезжает с нужной стороны, разделы листаются пальцем', async () => {
    const p = await phone('Galaxy S9+');
    await p.route('**/api/browse', (r) => r.fulfill({ json: [] })); // без рядов постеров: палец не попадёт на них случайно
    await p.goto(app);
    await signUp(p, 'tabby');
    await p.waitForSelector('#tabs');
    const now = () => p.evaluate(() => [document.body.dataset.tab, document.body.dataset.slide]);
    const pillAt = (name) => p.waitForFunction((n) => {
      const [a, b] = [document.getElementById('tabPill'), document.querySelector(`#tabs [data-go=${n}]`)].map((e) => e.getBoundingClientRect());
      return a.width > 0 && Math.abs(a.left - b.left) < 1 && Math.abs(a.width - b.width) < 1;
    }, name);
    await pillAt('home');
    const bars = await p.evaluate(async () => { // панель стоит на месте, пока экран едет
      const seen = new Set();
      const look = () => { const r = document.getElementById('tabs').getBoundingClientRect(); seen.add([r.left, r.top, r.width].map(Math.round).join()); };
      look();
      document.querySelector('#tabs [data-go=chats]').click();
      for (const end = performance.now() + 400; performance.now() < end;) { await new Promise(requestAnimationFrame); look(); }
      return [...seen];
    });
    assert.strictEqual(bars.length, 1, `панель сдвигалась: ${bars.join(' | ')}`);
    assert.deepStrictEqual(await now(), ['chats', 'next']);
    await pillAt('chats');
    await p.click('#tabs [data-go=rooms]');
    assert.deepStrictEqual(await now(), ['rooms', 'prev']);

    const cdp = await p.context().newCDPSession(p);
    const touch = (type, x, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: type === 'touchEnd' ? [] : [{ x, y }] });
    const drag = async (x1, y1, x2, y2, hold = 0) => {
      await touch('touchStart', x1, y1);
      for (let i = 1; i <= 6; i++) await touch('touchMove', x1 + (x2 - x1) * i / 6, y1 + (y2 - y1) * i / 6);
      if (hold) await p.waitForTimeout(hold);
      await touch('touchEnd');
    };
    const pages = () => p.evaluate(() => ['rooms', 'video'].map((n) => document.querySelector(`[data-pane=${n}]`).getBoundingClientRect().toJSON()));
    const calm = () => p.waitForFunction(() => !document.querySelector('.swiping, .peek') && [...document.querySelectorAll('[data-pane], h1')].every((e) => !e.style.translate && !e.style.top));
    // Палец ещё на экране: текущий раздел уехал за ним, соседний стоит вплотную рядом.
    await p.waitForTimeout(400); // раздел после нажатия доехал
    const [rest] = await pages();
    await touch('touchStart', 250, 400);
    for (const x of [230, 200, 130]) await touch('touchMove', x, 402);
    await p.waitForFunction((left) => Math.round(document.querySelector('[data-pane=rooms]').getBoundingClientRect().left - left) === -100, rest.left); // 230 → 130
    const [mine, near] = await pages();
    assert.strictEqual(Math.round(near.left - mine.left), await p.evaluate(() => innerWidth));
    assert.strictEqual(Math.round(near.top), Math.round(rest.top));
    for (const x of [180, 225]) await touch('touchMove', x, 402); // передумал и повёл обратно
    await touch('touchEnd');
    await calm();
    assert.strictEqual((await now())[0], 'rooms');

    await drag(250, 400, 90, 410); // палец влево — следующий раздел
    assert.deepStrictEqual(await now(), ['video', 'drag']);
    await calm();
    await pillAt('video');
    await drag(90, 400, 250, 410);
    assert.strictEqual((await now())[0], 'rooms');
    await drag(200, 400, 150, 400, 150); // чуть сдвинул и остановился — остаёмся
    await drag(200, 420, 180, 200); // прокрутка вниз — не листание
    assert.strictEqual((await now())[0], 'rooms');
    await drag(90, 400, 250, 410);
    assert.strictEqual((await now())[0], 'home');
    await drag(90, 400, 250, 410); // левее главной ничего нет
    assert.strictEqual((await now())[0], 'home');
    await calm(); // экран вернулся на место
    // Главная прокручена вниз: соседний раздел едет с начала, вместе с логотипом, и после смены ничего не прыгает.
    await p.evaluate(() => { document.getElementById('browse').style.minHeight = '3000px'; scrollTo(0, 900); });
    await touch('touchStart', 280, 400);
    for (const x of [260, 200, 100]) await touch('touchMove', x, 400);
    const tops = () => p.evaluate(() => ['h1', '[data-pane=rooms]'].map((q) => Math.round(document.querySelector(q).getBoundingClientRect().top)));
    await p.waitForFunction(() => document.querySelector('[data-pane=home]').style.translate === '-160px');
    const before = await tops();
    await touch('touchEnd');
    assert.strictEqual((await now())[0], 'rooms');
    await calm();
    assert.deepStrictEqual(await tops(), before);
    assert.strictEqual(await p.evaluate(() => scrollY), 0);
    await p.click('#tabs [data-go=home]');
    await p.evaluate(() => { const r = document.createElement('div'); r.className = 'rail'; r.id = 'railT'; r.style.height = '200px'; document.getElementById('browse').prepend(r); });
    await p.waitForFunction(() => !document.querySelector('[data-pane=home]').getAnimations().length); // раздел доехал: иначе палец мимо ряда
    const rail = await p.locator('#railT').boundingBox();
    await drag(250, rail.y + 50, 90, rail.y + 50); // ряд постеров листается сам
    assert.strictEqual((await now())[0], 'home');
    await p.context().close();
  });

  await t.test('компьютер: вкладки сверху; новый код, выход и удаление аккаунта только с паролем', async () => {
    const d = await phone('desktop');
    await d.goto(app);
    await d.waitForFunction(() => document.body.classList.contains('guest')); // ответ «кто вошёл» приходит чуть позже страницы
    assert.ok(await d.isHidden('#tabs'));
    await signUp(d, 'zoya');
    await d.waitForSelector('#tabs');
    const bar = await d.locator('#tabs').boundingBox();
    assert.ok(bar.y < 120 && bar.height < 120, `вкладки должны быть сверху: ${JSON.stringify(bar)}`);

    await tab(d, 'me');
    await d.click('#codeLink'); // новый код — только с паролем
    await d.fill('#aPass', 'long-password');
    await d.click('#authGo');
    await d.waitForSelector('#codeView:not([hidden])');
    await d.keyboard.press('Escape');
    await d.keyboard.press('Escape');
    await d.waitForTimeout(100);
    assert.ok(await d.isVisible('#codeView'));
    await d.click('#codeDone');

    await d.click('#logout'); // вышел: снова гость, ни вкладок, ни поиска
    await d.waitForFunction(() => document.body.classList.contains('guest'));
    assert.ok(await d.isHidden('#tabs'));

    // Рогатка на входе: неподошедший пароль улетает, при обрыве связи остаётся; у анимаций есть звуки.
    await d.evaluate(() => {
      window.beeps = 0;
      const real = AudioContext.prototype.createOscillator;
      AudioContext.prototype.createOscillator = function () { window.beeps++; return real.call(this); };
    });
    const passIs = (v) => d.waitForFunction((x) => document.getElementById('aPass').value === x, v);
    const sent = d.waitForRequest('**/api/login');
    await logIn(d, 'zoya', '12345678'); // слабый, но на входе силу не судим: запрос уходит
    await sent;
    await d.waitForFunction(() => /Неверный ник или пароль/.test(document.getElementById('authMsg').textContent));
    await passIs('');
    await d.waitForFunction(() => document.getElementById('slBall').getAnimations().length > 0 && document.getElementById('slBall').childElementCount === 8); // летят все восемь точек
    assert.ok(await d.evaluate(() => window.beeps) >= 4); // набор, кольцо, щелчок и свист
    // Звуки не приглушены (громкость задаёт телефон) и не хрипят: пик каждого между 0,3 и 1.
    const peaks = await d.evaluate(async () => {
      const was = actx;
      const list = [];
      for (const play of Object.values(SND)) {
        actx = new OfflineAudioContext(1, 57600, 48000);
        play(8);
        list.push((await actx.startRendering()).getChannelData(0).reduce((m, x) => Math.max(m, Math.abs(x)), 0));
      }
      actx = was;
      return list;
    });
    assert.ok(peaks.length === 4 && peaks.every((x) => x > 0.3 && x < 1), `громкость звуков: ${peaks}`);
    await d.route('**/api/login', (r) => r.abort());
    await d.fill('#aPass', 'long-password');
    assert.strictEqual(await d.getAttribute('#sling', 'class'), ''); // на входе без красного и зелёного
    await d.click('#authGo');
    await d.waitForFunction(() => /Нет связи/.test(document.getElementById('authMsg').textContent));
    assert.strictEqual(await d.inputValue('#aPass'), 'long-password');
    await d.unroute('**/api/login');
    await d.click('#authGo');
    await d.waitForSelector('#tabs');

    await tab(d, 'me');
    await d.click('summary'); // кнопка удаления лежит в «Правилах и конфиденциальности»
    await d.click('#delAccount'); // удаление — с паролем
    await d.fill('#aPass', 'wrong-password');
    await d.click('#authGo');
    await d.waitForFunction(() => /Неверный пароль/.test(document.getElementById('authMsg').textContent));
    assert.ok(await d.isVisible('#auth'));
    await d.fill('#aPass', 'long-password');
    await d.click('#authGo');
    await d.waitForFunction(() => document.body.classList.contains('guest'));
    assert.ok(await d.isHidden('#auth'));
    await logIn(d, 'zoya'); // аккаунта больше нет
    await d.waitForFunction(() => /Неверный ник или пароль/.test(document.getElementById('authMsg').textContent));
    await d.context().close();
  });

  await t.test('друзья и истории: ник, заявка, подтверждение, история с текстом видна только другу', async () => {
    const a = await phone('Galaxy S9+');
    const b = await phone('iPhone 13');
    const c = await phone('Galaxy S9+');
    for (const [p, login, name] of [[a, 'fr_anna', 'Аня'], [b, 'fr_boris', 'Боря'], [c, 'fr_vera', 'Вера']]) {
      await p.goto(app);
      await signUp(p, login, name);
      await tab(p, 'me');
    }
    const nick = async (p, value) => { // ник меняется в окне карандаша
      await p.click('#editBtn');
      await p.fill('#nick', value);
      await p.click('#nickSave');
    };
    await nick(a, 'anna_fr');
    await a.waitForFunction(() => /Ник сохранён/.test(document.getElementById('nickMsg').textContent));
    await a.keyboard.press('Escape');
    await nick(b, 'anna_fr'); // ник занят
    await b.waitForFunction(() => /занят/.test(document.getElementById('nickMsg').textContent));
    await b.fill('#nick', 'boris_fr');
    await b.click('#nickSave');
    await b.waitForFunction(() => /Ник сохранён/.test(document.getElementById('nickMsg').textContent));
    assert.strictEqual(await b.textContent('#meLogin'), 'boris_fr');
    await b.keyboard.press('Escape');

    // Боря находит Аню по нику и отправляет заявку.
    await b.click('#friendsBtn');
    assert.ok(await b.isHidden('#findForm')); // поиск по нику прячется за «＋👤», как в Инстаграме
    await b.click('#addPerson');
    await b.fill('#findNick', 'anna_fr');
    await b.click('#findGo');
    await b.click('#findOut button:has-text("Добавить в друзья")');
    await b.waitForSelector('#findOut button:has-text("Заявка отправлена")');
    await b.keyboard.press('Escape');

    // Аня видит красную точку и подтверждает.
    await a.evaluate(() => loadSocial());
    await a.waitForSelector('#reqDot:not([hidden])');
    assert.ok(await a.locator('#tabAva.dot').count());
    await a.click('#friendsBtn');
    await a.waitForFunction(() => document.querySelector('#frTabs [data-t=incoming] b').textContent === '1'); // вкладки со счётчиками
    await a.click('#frTabs [data-t=incoming]');
    await a.click('#frList button:has-text("Принять")');
    await a.waitForFunction(() => document.querySelector('#frTabs [data-t=incoming] b').textContent === '0');
    await a.click('#frTabs [data-t=friends]');
    await a.waitForFunction(() => /boris_fr/.test(document.getElementById('frList').textContent)); // ник жирно, имя серым
    await a.keyboard.press('Escape');

    // Аня выкладывает историю: фото из галереи и свой текст.
    assert.ok(await a.isHidden('#storyBtn')); // отдельной кнопки «История» нет: добавление в кружке аватарки
    const png = await a.evaluate(() => {
      const cv = document.createElement('canvas');
      cv.width = 1600;
      cv.height = 1000;
      const g = cv.getContext('2d');
      g.fillStyle = '#7c3aed';
      g.fillRect(0, 0, 1600, 1000);
      return cv.toDataURL('image/png').split(',')[1];
    });
    // «+» на кружке сразу открывает системный выбор фото (там же камера); окно с текстом — только после выбора.
    let chooser = a.waitForEvent('filechooser');
    await a.click('#meAdd');
    await (await chooser).setFiles([]); // отмена выбора ничего не открывает
    assert.ok(await a.evaluate(() => !document.getElementById('storyAdd').open));
    chooser = a.waitForEvent('filechooser');
    await a.click('#meAdd');
    await (await chooser).setFiles({ name: 'film.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
    await a.waitForSelector('#storyAdd[open]');
    await a.waitForSelector('#addGo:not([disabled])');
    assert.strictEqual(await a.locator('#storyAdd .pickFile').count(), 0); // кнопки «Выбрать фото из галереи» больше нет
    await a.fill('#addText', 'Смотрю Носферату');
    assert.strictEqual(await a.textContent('#addOverlay'), 'Смотрю Носферату'); // текст виден поверх фото
    await a.click('#addGo');
    await a.waitForSelector('#storyAdd:not([open])', { state: 'attached' });
    await a.waitForSelector('#meAva.ring'); // у аватарки появилось кольцо истории

    // Боря видит её и открывает; чужая Вера — нет.
    await b.evaluate(() => loadSocial());
    await b.click('#friendsBtn');
    await b.click('#frList .frAva');
    await b.waitForSelector('#storyView[open]');
    assert.strictEqual(await b.textContent('#svName'), 'Аня');
    assert.strictEqual(await b.textContent('#svText'), 'Смотрю Носферату');
    await b.waitForFunction(() => { const i = document.getElementById('svImg'); return i.complete && i.naturalWidth > 0; });
    await b.keyboard.press('Escape');
    await c.evaluate(() => loadSocial());
    const cChooser = c.waitForEvent('filechooser');
    await c.click('#meAvaBtn'); // своей истории нет — тап по кружку сразу открывает выбор фото
    await (await cChooser).setFiles([]);
    assert.ok(await c.evaluate(() => !document.getElementById('storyAdd').open));
    await c.click('#friendsBtn');
    await c.waitForFunction(() => !document.querySelector('#frList .frAva') && /Пока никого/.test(document.getElementById('frList').textContent)); // чужую историю Вера не видит
    await c.keyboard.press('Escape');

    // Аня удаляет историю — у Бори она пропадает.
    await a.click('#meAvaBtn'); // своя история: тап по кружку смотрит её
    await a.waitForSelector('#storyView[open]');
    a.once('dialog', (d) => d.accept());
    await a.click('#svDel');
    await a.waitForSelector('#storyView:not([open])', { state: 'attached' });
    await b.evaluate(() => loadSocial());
    await b.click('#friendsBtn');
    await b.waitForFunction(() => /Аня/.test(document.getElementById('frList').textContent) && !document.querySelector('#frList .frAva')); // Аня в друзьях, но кружка истории уже нет
    await b.keyboard.press('Escape');

    // Вера тоже подружилась с Аней: нужна, чтобы пересылать сообщения.
    await a.click('#friendsBtn');
    await a.click('#addPerson');
    await a.fill('#findNick', 'n_fr_vera');
    await a.click('#findGo');
    await a.click('#findOut button:has-text("Добавить в друзья")');
    await a.waitForSelector('#findOut button:has-text("Заявка отправлена")');
    await a.keyboard.press('Escape');
    await c.evaluate(() => loadSocial());
    await c.click('#friendsBtn');
    await c.click('#frTabs [data-t=incoming]');
    await c.click('#frList button:has-text("Принять")');
    await c.waitForFunction(() => document.querySelector('#frTabs [data-t=incoming] b').textContent === '0');
    await c.keyboard.press('Escape');

    // Окно «Друзья»: поиск фильтрует по нику и имени, тап по имени — профиль друга, оттуда «Написать».
    await a.evaluate(() => loadSocial());
    await a.click('#friendsBtn');
    await a.fill('#frSearch', 'бор');
    await a.waitForFunction(() => document.querySelectorAll('#frList .frRow').length === 1);
    await a.fill('#frSearch', 'zzz');
    await a.waitForFunction(() => /Никого не найдено/.test(document.getElementById('frList').textContent));
    await a.fill('#frSearch', '');
    await a.click('#frList .frRow:has-text("Боря") .frName');
    await a.waitForSelector('#friendSheet[open]');
    assert.strictEqual(await a.textContent('#pfName'), 'Боря');
    assert.strictEqual(await a.textContent('#pfNick'), '@boris_fr');
    await a.click('#pfWrite');
    await a.waitForSelector('#watch:not([hidden])');
    await a.waitForFunction(() => /Боря/.test(document.getElementById('status').textContent));
    assert.ok(await a.evaluate(() => document.body.classList.contains('dm')));
    for (const hidden of ['#filmCard', '#photoBtn', '#share', '#people']) assert.ok(await a.isHidden(hidden), hidden); // личный чат: без фильма, фото и приглашений
    assert.ok(await a.isVisible('#mic')); // голосовые есть
    assert.ok(await a.isVisible('#chatCard .callGo')); // и видеозвонок
    await a.fill('#text', 'привет, Боря');
    await a.press('#text', 'Enter');

    // У Бори красная точка и число на вкладке «Чаты» и на «Профиле»; в списке — последнее сообщение.
    await b.evaluate(() => loadSocial());
    await b.waitForSelector('#chatsDot:not([hidden])');
    assert.strictEqual(await b.textContent('#chatsDot'), '1');
    assert.ok(await b.locator('#tabAva.dot').count());
    await b.click('#tabs [data-go=chats]');
    await b.waitForSelector('#chatList .chRow.new:has-text("привет, Боря · сейчас")');
    await b.click('#chatList .chRow');
    await b.waitForSelector('#chat .line:has-text("привет, Боря")'); // история на месте
    await a.waitForSelector('#chat .tick.seen'); // у Ани «прочитано»
    await b.type('#text', 'ок');
    await a.waitForSelector('#typing:not([hidden])'); // «печатает…»
    await b.fill('#text', 'привет, Аня');
    await b.press('#text', 'Enter');
    await a.waitForSelector('#chat .line:has-text("привет, Аня")');

    // Как в мессенджерах: сообщений много, клавиатура открыта (экран стал ниже) — новое сообщение видно над полем ввода.
    await a.evaluate(() => { for (let i = 0; i < 30; i++) addChat({ id: 9000 + i, from: 'ab12cd34', name: 'Боря', text: 'старое ' + i, at: Date.now() - 1e6 }); });
    const full = a.viewportSize();
    await a.tap('#text');
    await a.setViewportSize({ width: full.width, height: Math.round(full.height * 0.55) });
    await a.waitForSelector('body.im.keys');
    await b.fill('#text', 'видно с клавиатурой?');
    await b.press('#text', 'Enter');
    await a.waitForSelector('#chat .line:has-text("видно с клавиатурой?")');
    await seesLast(a);
    await a.setViewportSize(full);
    await a.waitForSelector('body.im:not(.keys)');
    await seesLast(a);
    await a.evaluate(() => { document.getElementById('chat').scrollTop = 0; }); // листает старые — новое сообщение вниз не дёргает
    await a.waitForFunction(() => !atEnd);
    await b.fill('#text', 'последнее');
    await b.press('#text', 'Enter');
    await a.waitForSelector('#chat .line:has-text("последнее")', { state: 'attached' });
    assert.strictEqual(await a.evaluate(() => document.getElementById('chat').scrollTop), 0);

    // Пересылка: тап по сообщению → «Переслать» → друг → чат с готовым текстом в поле.
    await a.click('#chat .line:has-text("привет, Аня") .msg');
    await a.click('#menu [data-act=forward]');
    await a.waitForSelector('#fwdSheet[open]');
    assert.strictEqual(await a.locator('#fwdList .frRow').count(), 1); // только Вера: с Борей чат уже открыт
    await a.click('#fwdList .frRow:has-text("Вера") button:has-text("Выбрать")');
    await a.waitForFunction(() => /Вера/.test(document.getElementById('status').textContent));
    assert.strictEqual(await a.inputValue('#text'), 'Переслано: привет, Аня');
    await a.click('#back');
    await a.waitForSelector('#join:not([hidden])');
    assert.strictEqual(await a.evaluate(() => document.body.dataset.tab), 'me'); // вернулись туда, откуда пришли
    await a.click('#tabs [data-go=chats]');
    await a.waitForSelector('#chatList .chRow:has-text("последнее")'); // у Ани в «Чатах» разговор с Борей

    // Боря вышел из чата — точка на вкладке пропала.
    await b.click('#back');
    await b.waitForSelector('#chatsDot', { state: 'hidden' });
    assert.ok(!(await b.locator('#tabAva.dot').count()));

    // Аня убрала Борю из друзей, пока у него открыт чат: чат закрывается сам и объясняет почему.
    await b.click('#tabs [data-go=chats]');
    await b.click('#chatList .chRow');
    await b.waitForSelector('#chat .line:has-text("последнее")', { state: 'attached' });
    await a.click('#tabs [data-go=me]');
    await a.click('#friendsBtn');
    await a.click('#frList .frRow:has-text("Боря") .frName');
    a.once('dialog', (d) => d.accept());
    await a.click('#pfDel');
    await b.waitForFunction(() => /только друзьям/.test(document.getElementById('status').textContent));
    for (const p of [a, b, c]) await p.context().close();
  });

  await t.test('по приглашению: сначала регистрация, потом сразу «Войти в комнату» с именем аккаунта', async () => {
    const p = await phone('Galaxy S9+');
    await p.goto(`${app}/?room=e2e-invite`);
    await p.click('#inviteAuth [data-auth=register]');
    await p.evaluate(() => { document.getElementById('name').value = 'gosha'; });
    await tgShare(p, tel('gosha'));
    await p.waitForSelector('#tgState.ok');
    await p.fill('#aNick', 'gosha_g');
    await p.fill('#aPass', 'long-password');
    await p.click('#authGo');
    await p.click('#codeDone');
    await p.waitForSelector('#go:visible');
    assert.ok(await p.isHidden('#inviteAuth'));
    await p.click('#go');
    await p.waitForSelector('#people .person:has-text("gosha")');
    await p.context().close();
  });

  await t.test('кнопка «Назад» и «назад» телефона выводят из комнаты на главную', async () => {
    const p = await phone('Galaxy S9+');
    await p.goto(app);
    assert.ok(await p.isHidden('#newPrivate')); // на главной кнопки создания комнаты нет
    await logIn(p, 'gosha', undefined, 'gosha_g'); // зарегистрирован в тесте выше
    await tab(p, 'rooms'); // «Комната по приглашению» теперь на вкладке «Комнаты», а не на главной
    await p.click('#newPrivate');
    await p.waitForSelector('#watch:not([hidden])');
    await p.evaluate((u) => shareUrl(u), FILM);
    await p.click('#back');
    await p.waitForSelector('#join:not([hidden])');
    assert.ok(await p.isVisible('#tabs'));
    assert.strictEqual(new URL(p.url()).search, '');
    assert.strictEqual(await p.evaluate(() => document.getElementById('v').getAttribute('src')), null); // фильм не играет за кадром
    assert.ok(await p.isHidden('#toast')); // и ошибки видео не всплывает
    await tab(p, 'rooms');
    await p.click('#newPrivate');
    await p.waitForSelector('#watch:not([hidden])');
    await p.goBack();
    await p.waitForSelector('#join:not([hidden])');
    assert.ok(await p.isHidden('#watch'));
    await p.context().close();
  });

  await t.test('открытая комната: видна в списке, зайти может любой, ушедший — не в сети', async () => {
    const host = await phone('Galaxy S9+');
    await host.goto(app);
    await tab(host, 'rooms');
    await host.fill('#title', 'Ужасы в пятницу');
    await host.click('#newPublic');
    await signUp(host, 'vika', 'Вика');
    await host.waitForFunction(() => document.getElementById('status').textContent.includes('Ужасы в пятницу'));
    const guest = await phone('iPhone 13');
    await guest.goto(app);
    await tab(guest, 'rooms');
    await guest.click('#publicRooms .pick:has-text("Ужасы в пятницу")');
    await signUp(guest, 'gena', 'Гена');
    await host.waitForFunction(() => document.getElementById('status').textContent.includes('в комнате 2'));
    await guest.fill('#text', 'я тут');
    await guest.click('#send');
    await host.waitForSelector('#chat .line .ava.on');
    await guest.context().close();
    await host.waitForSelector('#chat .line .ava:not(.on)');
    await host.context().close();
  });

  await t.test('открытая комната: пожаловаться может любой, выгнать — только хозяин', async () => {
    const host = await phone('Galaxy S9+');
    await host.goto(app);
    await tab(host, 'rooms');
    await host.fill('#title', 'Комедии');
    await host.click('#newPublic');
    await signUp(host, 'zoya', 'Зоя');
    const enter = async (device, login, name) => {
      const p = await phone(device);
      await p.goto(app);
      await tab(p, 'rooms');
      await p.click('#publicRooms .pick:has-text("Комедии")');
      await signUp(p, login, name);
      await p.waitForSelector('#people .person:has-text("Зоя · хозяин")');
      return p;
    };
    const say = async (p, text) => { await p.fill('#text', text); await p.click('#send'); };
    const line = (p, text) => p.locator('#chat .line', { hasText: text });
    const troll = await enter('iPhone 13', 'tolik', 'Толик');
    const guest = await enter('Galaxy S9+ landscape', 'ulya', 'Уля');
    await host.evaluate((u) => shareUrl(u), FILM);
    await guest.click('#fsBtn'); // гость смотрит на весь экран: меню, карточка и уведомление должны быть видны и там
    const spam = 'спам '.repeat(60).trim(); // длинное: чат прокручен, и меню само в видимую часть не попадает
    await say(troll, spam);
    await say(guest, 'хватит');
    const menuFits = (p) => p.waitForFunction(() => {
      const [m, c] = ['menu', 'chat'].map((id) => document.getElementById(id).getBoundingClientRect());
      return m.height && m.top >= c.top - 1 && m.bottom <= c.bottom + 1 && m.right <= c.right + 1;
    });

    // Меню: у своего сообщения этих кнопок нет, у чужого гость может только пожаловаться.
    await line(guest, 'хватит').locator('.addReact').click();
    for (const act of ['report', 'kick']) assert.ok(await guest.isHidden(`#menu [data-act=${act}]`), act);
    await line(guest, 'спам').locator('.addReact').click();
    await menuFits(guest);
    await say(host, 'новое'); // пришло новое — меню не уезжает из-под пальца
    await line(guest, 'новое').waitFor({ state: 'attached' });
    await menuFits(guest);
    assert.ok(await guest.isHidden('#menu [data-act=kick]'));
    await guest.click('#menu [data-act=report]');
    await guest.waitForSelector('#personSheet[open]');
    assert.deepStrictEqual([await guest.textContent('#psName'), await guest.textContent('#psMsg')], ['Толик', spam]);
    assert.ok(await guest.isHidden('#psKick'));
    await guest.waitForFunction(() => document.getElementById('psReport').getBoundingClientRect().bottom <= innerHeight); // видна без прокрутки
    await guest.fill('#psWhy', 'мешает смотреть');
    await guest.click('#psReport');
    await guest.waitForSelector('#toast:has-text("Жалоба отправлена")');
    assert.ok(await guest.evaluate(() => document.fullscreenElement && document.getElementById('toast').matches(':popover-open'))); // в верхнем слое: иначе оно под фильмом
    assert.match(tgSent.at(-1), /«Комедии»[^]*Толик, @n_tolik[^]*спам[^]*мешает смотреть[^]*Уля, @n_ulya/); // дошла до владельца сайта
    // Сообщения этого человека пропали только у пожаловавшегося — и новые тоже.
    await line(guest, 'спам').waitFor({ state: 'detached' });
    await say(troll, 'ещё спам');
    await line(host, 'ещё спам').waitFor();
    await say(host, 'тише');
    await line(guest, 'тише').waitFor();
    assert.strictEqual(await line(guest, 'спам').count(), 0);

    // Хозяин нажимает на человека в списке. «Отмена» ничего не меняет.
    await host.click('#people button:has-text("Толик")');
    host.once('dialog', (d) => d.dismiss());
    await host.click('#psKick');
    assert.strictEqual(await host.locator('#people button:has-text("Толик")').count(), 1);
    host.once('dialog', (d) => d.accept());
    if (!(await host.isVisible('#personSheet'))) await host.click('#people button:has-text("Толик")');
    await host.click('#psKick');
    await troll.waitForSelector('#joinMsg:has-text("выгнал")');
    assert.ok(await troll.isHidden('#watch'));
    await host.waitForFunction(() => !document.getElementById('people').textContent.includes('Толик'));
    assert.strictEqual(await line(host, 'спам').count(), 0); // его сообщения удалены
    assert.strictEqual(await host.locator('#personSheet[open]').count(), 0);
    // Обновил страницу и зашёл из списка — снова не пускает.
    await troll.reload();
    await tab(troll, 'rooms');
    await troll.click('#publicRooms .pick:has-text("Комедии")');
    await troll.waitForSelector('#joinMsg:has-text("выгнал")');
    assert.match(await host.textContent('#status'), /в комнате 2/);

    // Из меню сообщения хозяин выгоняет и того, кто уже ушёл.
    await guest.context().close();
    await host.waitForFunction(() => document.getElementById('status').textContent.includes('в комнате 1'));
    await line(host, 'хватит').locator('.addReact').click();
    await menuFits(host);
    host.once('dialog', (d) => d.accept());
    await host.click('#menu [data-act=kick]');
    await line(host, 'хватит').waitFor({ state: 'detached' });
    for (const p of [troll, host]) await p.context().close();
  });

  await t.test('поиск: подсказки при вводе, фильм открывается у обоих, качество меняется у обоих', async () => {
    // Запросы страницы к нашим /search и /movie подменяем; серверную часть проверяет server.test.js.
    const queries = [];
    await galaxy.route(/\/search\?/, (r) => {
      queries.push(new URL(r.request().url()).searchParams.get('q'));
      r.fulfill({ json: [{ id: 'film-1', title: '<b>Носферату</b>', year: '1922' }] });
    });
    await galaxy.route(/\/movie\?id=film-1$/, (r) => r.fulfill({ json: {
      pick: 1,
      options: [
        { url: '/video?id=film-1&file=hd.mp4', label: '1080p · 1,9 ГБ' },
        { url: '/video?id=film-1&file=sd.mp4', label: '480p · 598 МБ' },
      ],
    } }));

    const chatBefore = await galaxy.locator('#chat .msg').count();
    await galaxy.locator('#q').pressSequentially('Нос', { delay: 50 }); // печатает по букве, кнопку «Найти» не жмём
    await galaxy.waitForSelector('.pick');
    assert.deepStrictEqual(queries, ['Нос']); // один запрос после паузы, а не на каждую букву
    assert.strictEqual(await galaxy.textContent('.pick'), '<b>Носферату</b> (1922)'); // HTML из названия не выполняется

    await galaxy.click('.pick');
    const sd = '/video?id=film-1&file=sd.mp4';
    await iphone.waitForFunction((u) => sharedUrl === u, sd); // по умолчанию 480p
    await iphone.waitForFunction(() => document.getElementById('v').readyState > 0); // видео через /video реально загрузилось
    assert.strictEqual(await galaxy.inputValue('#quality'), sd);
    assert.deepStrictEqual(await galaxy.locator('#quality option').allTextContents(), ['1080p · 1,9 ГБ', '480p · 598 МБ']);
    assert.ok(await galaxy.isVisible('#qualityBox'));

    await galaxy.selectOption('#quality', { index: 0 });
    await iphone.waitForFunction((u) => sharedUrl === u, '/video?id=film-1&file=hd.mp4');

    assert.ok(await galaxy.isHidden('#audioBox')); // в Chrome нет выбора звуковой дорожки, пустой список не показываем
    assert.strictEqual(await galaxy.locator('#chat .msg').count(), chatBefore); // в чат поиск ничего не пишет
    assert.strictEqual(await iphone.locator('.pick').count(), 0); // результаты видит только тот, кто искал
  });

  await t.test('поиск не ответил: понятное сообщение', async () => {
    await galaxy.route(/\/search\?/, (r) => r.fulfill({ status: 502 }));
    await galaxy.fill('#q', 'nosferatu');
    await galaxy.click('#find button');
    await galaxy.waitForFunction(() => document.getElementById('findStatus').textContent.includes('не ответил'));
  });

  await t.test('видео не открывается: показывается подсказка', async () => {
    await galaxy.evaluate((u) => shareUrl(u), '/video?id=film-1&file=nope.mp4');
    await galaxy.waitForFunction(() => document.getElementById('status').textContent.includes('не открывается'));
  });

  await t.test('обсуждения: оценка 1–5, публичный отзыв виден другому, обсуждение вдвоём', async () => {
    try {
      for (const p of [galaxy, iphone]) await p.route(/\/poster\?/, (r) => r.fulfill({ status: 404 }));
      await galaxy.click('#back');
      await tab(galaxy, 'talk');
      const row = galaxy.locator('#myFilms .film').first(); // фильм из поиска запомнился
      await row.locator('b:has-text("Nosferatu")').waitFor();
      await row.locator('.stars button[aria-label="4 из 5"]').click();
      await row.locator('.note:has-text("★ 4 · 1 оценка")').waitFor();
      await row.locator('button:has-text("Обсудить публично")').click();
      await galaxy.waitForSelector('#filmView:not([hidden])');
      assert.strictEqual(await galaxy.getAttribute('#myStars button[aria-label="4 из 5"]', 'aria-pressed'), 'true');
      await galaxy.click('#myStars button[aria-label="5 из 5"]');
      await galaxy.fill('#reviewText', 'Жуткий и красивый <script>');
      await galaxy.click('#reviewSend');
      await galaxy.waitForFunction(() => document.getElementById('reviewMsg').textContent.includes('Сохранено'));
      assert.match(await galaxy.textContent('#filmAvg'), /★ 5 · 1 оценка/);

      // Фильм открыла Аня, но он есть и в «Моих фильмах» Бори; отзыв Ани виден всем.
      await iphone.click('#back');
      await tab(iphone, 'talk');
      await iphone.locator('#myFilms b:has-text("Nosferatu")').waitFor();
      await iphone.locator('#hotFilms .pick:has-text("Nosferatu")').click();
      await iphone.waitForSelector('#reviews .review');
      assert.strictEqual(await iphone.textContent('#reviews .review p'), 'Жуткий и красивый <script>'); // HTML не выполняется
      assert.match(await iphone.textContent('#reviews .review b'), /^Аня/);
      // Ответ на чужой отзыв.
      await iphone.click('#reviews .review button:has-text("Ответить")');
      await iphone.fill('.replyForm input', 'Согласен <i>');
      await iphone.click('.replyForm button');
      await iphone.waitForSelector('#reviews .reply');
      assert.strictEqual(await iphone.textContent('#reviews .reply p'), 'Согласен <i>');
      // Аня видит ответ, может убрать его, а потом удалить и свой отзыв.
      galaxy.on('dialog', (dlg) => dlg.accept());
      await galaxy.click('#filmBack');
      await galaxy.locator('#myFilms button:has-text("Обсудить публично")').first().click();
      await galaxy.locator('#reviews .reply p:has-text("Согласен")').waitFor();
      await galaxy.click('#reviews .reply button:has-text("Удалить")');
      await galaxy.waitForSelector('#reviews .reply', { state: 'detached' });
      await galaxy.click('#reviews .review button:has-text("Удалить отзыв")');
      await galaxy.locator('#reviews:has-text("Отзывов пока нет")').waitFor();
      assert.strictEqual(await galaxy.inputValue('#reviewText'), '');
      await iphone.click('#filmBack');
      await iphone.locator('#myFilms .film button:has-text("Обсудить вдвоём")').first().click();
      await iphone.waitForFunction(() => document.getElementById('status').textContent.includes('Обсуждение: Nosferatu'));
    } finally {
      // здесь ничего не возвращаем: подмена archive.org снимается в конце всего теста
    }
  });

  await t.test('каталог: баннер и ряды, карточка фильма, «Мой список», «Смотреть» и «Продолжить просмотр»', async () => {
    const films = [{ id: 'film-1', title: 'Nosferatu', year: '1922' }, { id: 'film-2', title: 'Metropolis', year: '1927' }];
    await galaxy.route('**/api/browse', (r) => r.fulfill({ json: [{ title: 'Популярное', films }, { title: 'Комедии', films: [films[1]] }] }));
    await galaxy.route(/\/api\/about\?/, (r) => r.fulfill({ json: { id: 'film-1', title: 'Nosferatu', year: '1922', runtime: '01:34:00', desc: 'Страшно <i>очень</i>', genres: ['horror'] } }));
    await galaxy.route(/\/movie\?id=/, (r) => r.fulfill({ json: { pick: 0, options: [{ url: FILM, label: '480p' }] } }));
    await galaxy.evaluate(() => { catalog = null; localStorage.removeItem('mylist'); localStorage.removeItem('resume'); renderBrowse(); });
    await tab(galaxy, 'home');
    await galaxy.waitForSelector('#banner:not([hidden]) h2');
    assert.match(await galaxy.textContent('#banner .tag'), /Фильм дня/);
    assert.deepStrictEqual(await galaxy.locator('#shelves .shelf h3').allTextContents(), ['Популярное', 'Комедии']);

    // Карточка фильма: описание без разметки, добавить в «Мой список».
    await galaxy.locator('#shelves .tile:has-text("Metropolis")').first().click();
    await galaxy.waitForSelector('#filmSheet[open]');
    assert.strictEqual(await galaxy.textContent('#sheetTitle'), 'Metropolis');
    await galaxy.click('#sheetList');
    assert.strictEqual(await galaxy.textContent('#sheetList'), '✓ В моём списке');
    await galaxy.click('#sheetClose');
    await galaxy.locator('#shelves .shelf h3:has-text("Мой список")').waitFor();
    await galaxy.locator('#shelves .tile:has-text("Nosferatu")').first().click();
    await galaxy.waitForFunction(() => document.getElementById('sheetDesc').textContent.includes('Страшно'));
    assert.strictEqual(await galaxy.textContent('#sheetDesc'), 'Страшно <i>очень</i>'); // HTML не выполняется
    assert.match(await galaxy.textContent('#sheetMeta'), /1922 · 1 ч 34 мин · Horror/);

    // «Смотреть»: комната с фильмом создаётся сама.
    await galaxy.click('#sheetPlay');
    await galaxy.waitForSelector('#watch:not([hidden])');
    await galaxy.waitForFunction(() => document.getElementById('findStatus').textContent.includes('«Nosferatu» открыт'));
    assert.ok((await galaxy.evaluate(() => document.getElementById('v').src)).endsWith(FILM));

    // Вышли и вернулись: фильм с позицией — в ряду «Продолжить просмотр», кнопка продолжает с того же места.
    await galaxy.click('#back');
    await galaxy.evaluate(() => { localStorage.setItem('resume', JSON.stringify([{ id: 'film-1', title: 'Nosferatu', year: '1922', t: 600, d: 5640, at: Date.now() }])); renderBrowse(); });
    await galaxy.waitForSelector('#shelves .shelf:first-child h3:has-text("Продолжить просмотр")');
    assert.match(await galaxy.getAttribute('#shelves .shelf:first-child .bar i', 'style'), /width: 11%/);
    await galaxy.locator('#shelves .shelf:first-child .tile').click();
    assert.strictEqual(await galaxy.textContent('#sheetPlay'), '▶ Продолжить с 10:00');
    await galaxy.click('#sheetClose');
  });

  await t.test('поиск на главной, рекомендации, субтитры и перемотка на 10 секунд', async () => {
    const f = (id, title, year = '1930') => ({ id, title, year });
    const [nos, dra, vam, hum] = [f('film-1', 'Nosferatu', '1922'), f('film-3', 'Dracula'), f('film-4', 'Vampyr'), f('film-5', 'Humor')];
    await galaxy.route('**/api/browse', (r) => r.fulfill({ json: [{ title: 'Популярное', films: [nos, hum] }, { title: 'Ужасы', films: [nos, dra, vam] }, { title: 'Комедии', films: [hum] }] }));
    await galaxy.route(/\/search\?/, (r) => r.fulfill({ json: [dra, vam] }));
    await galaxy.route(/\/movie\?id=/, (r) => r.fulfill({ json: { pick: 0, options: [{ url: FILM, label: '480p' }], subs: [{ url: '/sub?id=film-1&file=a.srt', label: 'English (авто)' }] } }));
    await galaxy.route(/\/sub\?/, (r) => r.fulfill({ contentType: 'text/vtt', body: 'WEBVTT\n\n00:00:00.000 --> 00:00:30.000\nПривет\n' }));
    await galaxy.evaluate(() => { catalog = null; localStorage.setItem('mylist', JSON.stringify([{ id: 'film-1', title: 'Nosferatu', year: '1922' }])); localStorage.removeItem('resume'); renderBrowse(); });
    await tab(galaxy, 'home');

    // Рекомендация по жанру «Ужасы»: фильмы ряда без уже виденного Носферату.
    await galaxy.locator('#shelves .shelf h3:has-text("Потому что вы смотрели «Nosferatu»")').waitFor();
    const rec = galaxy.locator('#shelves .shelf:has(h3:has-text("Потому что")) .tile b');
    assert.deepStrictEqual(await rec.allTextContents(), ['Dracula', 'Vampyr']);

    // Поиск на главной: плитки результатов, карточка по нажатию, очистка.
    await galaxy.fill('#hq', 'vamp');
    await galaxy.waitForSelector('#homeResults .tile b');
    assert.deepStrictEqual(await galaxy.locator('#homeResults .tile b').allTextContents(), ['Dracula', 'Vampyr']);
    await galaxy.locator('#homeResults .tile:has-text("Vampyr")').click();
    assert.strictEqual(await galaxy.textContent('#sheetTitle'), 'Vampyr');
    await galaxy.click('#sheetClose');
    await galaxy.click('#hqClear');
    assert.strictEqual(await galaxy.locator('#homeResults .tile').count(), 0);

    // В комнате: субтитры включаются выбором, перемотка на 10 секунд.
    await galaxy.locator('#shelves .tile:has-text("Nosferatu")').first().click();
    await galaxy.click('#sheetPlay');
    await galaxy.waitForSelector('#subBox:not([hidden])');
    await galaxy.waitForSelector('#playerBar:not([hidden])');
    assert.deepStrictEqual(await galaxy.locator('#sub option').allTextContents(), ['Выкл', 'English (авто)']);
    await galaxy.selectOption('#sub', { label: 'English (авто)' });
    await galaxy.waitForFunction(() => document.getElementById('v').textTracks[0]?.cues?.length === 1);
    assert.strictEqual(await galaxy.evaluate(() => document.getElementById('v').textTracks[0].mode), 'showing');
    await galaxy.selectOption('#sub', { label: 'Выкл' });
    assert.strictEqual(await galaxy.locator('#v track').count(), 0);
    await galaxy.click('#fwd10');
    const t = await galaxy.evaluate(() => [document.getElementById('v').currentTime, document.getElementById('v').duration]);
    near(t[0], Math.min(t[1], 10), 1);
    await galaxy.click('#back10');
    assert.ok((await galaxy.evaluate(() => document.getElementById('v').currentTime)) < t[0]);
  });
  await t.test('вкладка «Видео»: ссылка YouTube сразу открывает комнату, поиск по словам, без ключа — подсказка, история', async () => {
    const p = await tubePhone('Galaxy S9+', 'vera', 'Вера');
    await p.click('#tabs [data-go=video]');
    const cut = await p.evaluate(() => [...document.querySelectorAll('#tabs button')].filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.dataset.go));
    assert.deepStrictEqual(cut, []); // шесть подписей помещаются и на узком телефоне

    // Код ролика — из любой ссылки, даже с текстом вокруг.
    const id = 'dQw4w9WgXcQ';
    const links = [`https://www.youtube.com/watch?v=${id}`, `youtube.com/watch?app=desktop&v=${id}&t=10s`, `Смотри! https://youtu.be/${id}?si=a_b-c`,
      `https://m.youtube.com/shorts/${id}`, `https://music.youtube.com/watch?v=${id}&list=x`, `https://www.youtube.com/live/${id}?feature=share`, `https://www.youtube.com/embed/${id}`];
    assert.deepStrictEqual(await p.evaluate((l) => l.map(ytId), links), links.map(() => id));
    const other = ['nosferatu', 'https://www.youtube.com/@kanal', `https://www.youtube.com/playlist?list=PL${id}`, 'https://youtu.be/short', `https://youtu.be/${id}0`];
    assert.deepStrictEqual(await p.evaluate((l) => l.map((x) => ytId(x) || ''), other), other.map(() => ''));

    // Ключа для поиска на сервере нет: ведём на YouTube за ссылкой.
    await p.fill('#yq', 'кот и пёс');
    await p.press('#yq', 'Enter');
    await p.waitForSelector(`#srcOut a[href="https://www.youtube.com/results?search_query=${encodeURIComponent('кот и пёс')}"]`);
    assert.match(await p.textContent('#srcOut'), /Поделиться/);
    // Ключ есть: ответы плитками, нажатие открывает комнату по приглашению с этим роликом.
    await p.route(/\/api\/yt\?/, (r) => r.fulfill({ json: [{ id: '-aaaaaaaaaa', title: '<b>Кот</b>', by: 'Канал' }] }));
    await p.press('#yq', 'Enter');
    await p.waitForFunction(() => document.querySelector('#srcOut .tile img')?.naturalWidth > 0); // картинку с YouTube политика страницы пропускает
    assert.strictEqual(await p.textContent('#srcOut .tile'), '<b>Кот</b>Канал'); // HTML из названия не выполняется
    await p.click('#srcOut .tile');
    await p.waitForFunction(() => sharedUrl === '/yt?v=-aaaaaaaaaa' && document.getElementById('status').textContent.includes('<b>Кот</b>'));
    await tube(p, () => fake.press());
    await p.waitForFunction(() => localStorage.getItem('tubes')?.includes('Ролик -aaaaaaaaaa')); // название сообщает сам плеер
    await p.click('#back');
    await p.waitForSelector('#tabs');
    assert.strictEqual(await p.locator('#stage iframe').count(), 0); // вышли — ролик не играет за кадром

    await p.click('#tabs [data-go=video]');
    await p.fill('#yq', links[2]); // вставили ссылку — «Найти» не нажимаем
    await p.waitForFunction((u) => sharedUrl === u, `/yt?v=${id}`);
    await tube(p, () => fake.press());
    await p.waitForFunction((x) => localStorage.getItem('tubes').includes(`Ролик ${x}`), id);
    await p.click('#back');
    await p.click('#tabs [data-go=video]');
    await p.click('#srcs [data-src=seen]');
    assert.deepStrictEqual(await p.locator('#srcOut .tile b').allTextContents(), [`Ролик ${id}`, 'Ролик -aaaaaaaaaa']); // последний — первым
    await p.click('#srcs [data-src=films]');
    assert.strictEqual(await p.evaluate(() => document.body.dataset.tab), 'home');
    await p.context().close();
  });

  await t.test('YouTube в комнате: пуск, пауза и перемотка у всех', async () => {
    const [a, b] = await tubePair('tube', ['gleb', 'Глеб'], ['dina', 'Дина']);
    assert.strictEqual((await tubeLook(b)).state, -1); // открылся, но сам не запустился
    assert.strictEqual(await tube(b, () => document.referrer), ''); // адрес комнаты с её кодом YouTube не получает

    await tube(a, () => fake.press());
    await a.waitForTimeout(1200);
    await tubeTogether(a, b);
    for (const p of [a, b]) await p.evaluate(() => { window.pauses = 0; document.querySelector('#stage iframe').addEventListener('pause', () => { pauses++; }); });
    for (const t of [100, 200]) {
      await tube(a, (x) => fake.seekTo(x), t);
      await a.waitForTimeout(1500);
      assert.ok((await tubeTogether(a, b)) > t);
    }
    for (const p of [a, b]) assert.strictEqual(await p.evaluate(() => pauses), 0); // миг паузы при перемотке — не пауза
    // У второго перемотка грузится долго: первого он к себе не отматывает.
    await b.evaluate(() => { window.tubeLag = 3000; });
    await tube(a, () => fake.seekTo(250));
    await a.waitForTimeout(4000);
    assert.ok((await tubeLook(a)).t > 253);
    // А если тем временем пришли следующая перемотка и пауза, он не возвращает всех на прежнее место.
    await tube(a, () => { fake.seekTo(300); setTimeout(() => fake.seekTo(400), 700); setTimeout(() => fake.pauseVideo(), 1400); });
    await a.waitForTimeout(5000);
    for (const p of [a, b]) {
      const { state, t } = await tubeLook(p);
      assert.strictEqual(state, 2);
      near(t, 400, 2);
    }

    for (const p of [a, b]) await p.context().close();
  });

  await t.test('YouTube в комнате: опоздавший никого не запускает и не отматывает; запрет автозапуска, реклама перед роликом', async () => {
    const [a, c] = await tubePair('late', ['ignat', 'Игнат'], ['zoya', 'Зоя']);
    await tube(a, () => fake.press());
    await a.waitForTimeout(1200);
    await tube(a, () => { fake.seekTo(400); setTimeout(() => fake.pauseVideo(), 600); });
    await a.waitForTimeout(1500);
    // Комната на паузе: ничего не запускается, даже если место сменили при нём; его ▶ продолжает у всех с этого места.
    await tubeEnter(c, 'late');
    await tube(c, () => 0);
    await tube(a, () => fake.seekTo(500));
    await c.waitForTimeout(1200);
    assert.strictEqual((await tubeLook(c)).state, -1);
    assert.deepStrictEqual(await tubeLook(a), { state: 2, t: 500 });
    await tube(c, () => fake.press());
    await a.waitForTimeout(1500);
    assert.ok((await tubeTogether(a, c)) >= 500);

    // Плеер за краем экрана: по правилам YouTube сами его не запускаем, пока его не видно.
    await tubeEnter(c, 'late', () => { window.tubeBlocked = true; document.getElementById('stage').style.marginTop = '2000px'; });
    await tube(c, () => 0);
    await c.waitForTimeout(800);
    const hint = () => /нажмите ▶/.test(document.getElementById('callNote').textContent);
    assert.ok(!await c.evaluate(hint));
    // iPhone не даёт запускать без нажатия: подсказываем. Нажал не сразу — догоняет остальных, а не отматывает их.
    await c.evaluate(() => { document.getElementById('stage').style.marginTop = ''; });
    await c.waitForFunction(hint);
    await c.waitForTimeout(3000);
    let was = (await tubeLook(a)).t;
    await tube(c, () => fake.press());
    await c.waitForTimeout(1500);
    assert.ok((await tubeTogether(a, c)) > was + 1);

    // Перед роликом реклама, и плеер отдаёт её время: она никого не останавливает и не отматывает.
    await tubeEnter(c, 'late', () => { window.tubeBlocked = true; });
    await c.waitForFunction(hint);
    was = (await tubeLook(a)).t;
    await tube(c, () => { fake.press(); fake.leak(1500); });
    await c.waitForTimeout(3000);
    assert.ok((await tubeTogether(a, c)) > was + 2);
    for (const p of [a, c]) await p.context().close();
  });

  await t.test('YouTube в комнате: реклама посреди ролика, конец и следующий ролик, запрет автора, переход к фильму', async () => {
    const [a, b] = await tubePair('tube2', ['kira', 'Кира'], ['oleg', 'Олег']);
    await tube(a, () => fake.press());
    await a.waitForTimeout(1200);
    await tube(a, () => fake.seekTo(200));
    await a.waitForTimeout(1500);
    // Плеер отдал время рекламы вместо времени ролика — остальных не отматываем.
    await tubeTogether(a, b);
    const t1 = (await tubeLook(b)).t;
    await tube(a, () => fake.leak(1200));
    await a.waitForTimeout(2000);
    assert.ok((await tubeLook(b)).t > t1 + 1.5);
    // Реклама посреди ролика: остальные ждут и продолжают вместе.
    await tube(a, () => fake.midroll(1500));
    await a.waitForTimeout(1000);
    assert.strictEqual((await tubeLook(b)).state, 2);
    await a.waitForTimeout(6500); // отставание в пару секунд выравнивается раз в 5 секунд
    await tubeTogether(a, b, 2.5);

    // Досмотрели до конца и включили сначала.
    await tube(a, () => fake.set(0, 600));
    await a.waitForTimeout(1200);
    assert.strictEqual((await tubeLook(b)).state, 2);
    await tube(b, () => fake.seekTo(590)); // с конца ролика перемотка сама запускает его, а комната на паузе
    await a.waitForTimeout(1500);
    for (const p of [a, b]) assert.deepStrictEqual(await tubeLook(p), { state: 2, t: 590 });
    await tube(a, () => fake.set(1, 0));
    await a.waitForTimeout(1500);
    assert.ok((await tubeTogether(a, b)) < 5);

    // Пока у второго шла реклама перед роликом, первый нажал паузу: второй после рекламы не запускает всех снова.
    await tubeEnter(b, 'tube2', () => { window.tubeAd = 2500; });
    await tube(b, () => 0);
    await b.waitForTimeout(700);
    await tube(a, () => fake.pauseVideo());
    await b.waitForTimeout(3500);
    assert.deepStrictEqual([(await tubeLook(a)).state, (await tubeLook(b)).state], [2, 2]);

    // В плеере вдруг другой ролик: посреди нашего это может быть реклама — остальных не трогаем; выбрали в конце — включаем у всех.
    await tube(a, () => fake.press());
    await a.waitForTimeout(1200);
    await tubeTogether(a, b);
    const t2 = (await tubeLook(b)).t;
    await tube(a, () => fake.next('advertising'));
    await a.waitForTimeout(1500);
    assert.ok((await tubeLook(b)).t > t2 + 1);
    await tube(b, () => fake.set(0, 600));
    await b.waitForTimeout(1200);
    await tube(b, () => fake.next('bbbbbbbbbbb'));
    for (const p of [a, b]) await p.waitForFunction(() => sharedUrl === '/yt?v=bbbbbbbbbbb');

    await tube(a, () => fake.events.onError({ data: 150 }));
    await a.waitForFunction(() => document.getElementById('status').textContent.includes('не разрешает'));
    await a.evaluate((u) => shareUrl(u), FILM); // другой источник — плеер YouTube исчезает у всех
    await b.waitForFunction(() => document.getElementById('v').readyState > 0 && !document.querySelector('#stage iframe'));
    await a.context().close();
    await b.context().close();
  });

  // Правила YouTube: плеер не меньше 200×200, поверх него нельзя показывать ничего.
  await t.test('YouTube: плеер не меньше 200×200 и ничем не закрыт — в комнате, на весь экран, при наборе и звонке', async () => {
    const p = await tubePhone('Galaxy S9+', 'raya', 'Рая');
    await p.click('#tabs [data-go=video]');
    await p.fill('#yq', 'https://youtu.be/dQw4w9WgXcQ');
    await tube(p, () => 0);
    await p.evaluate(() => { // звонок: приглашение, два окошка и подсказка
      inCall = true;
      paintStage();
      for (const id of ['ring', 'callNote']) document.getElementById(id).hidden = false;
      document.getElementById('ringWho').textContent = 'Звонит Глеб';
      for (let i = 0; i < 2; i++) document.getElementById('callTiles').append(Object.assign(document.createElement('div'), { className: 'cTile' }));
    });
    const check = async (where) => {
      await p.waitForTimeout(450); // шторка чата доезжает
      const r = await p.evaluate(() => {
        const box = (e) => e.getBoundingClientRect();
        toast('Нет связи'); // ошибка не должна лечь на плеер
        burst(document.getElementById('chat')); // и «взрыв» эмодзи — разлететься поверх него
        const film = box(document.querySelector('#stage iframe'));
        const over = [...document.querySelectorAll('#stageBar button, .cTile, #ring, #callNote, #chatCard, #toast, .particle')]
          .filter((e) => e.checkVisibility({ visibilityProperty: true })).filter((e) => {
            const x = box(e);
            return e.className === 'particle' || x.width && x.left < film.right - 1 && x.right > film.left + 1 && x.top < film.bottom - 1 && x.bottom > film.top + 1;
          });
        const says = [...document.querySelectorAll('#callNote, #toast')].some((e) => e.textContent === 'Нет связи' && e.checkVisibility());
        return { w: film.width, h: film.height, over: over.map((e) => e.id || e.className), says, left: film.left, right: film.right - innerWidth };
      });
      assert.ok(r.w >= 200 && r.h >= 200 && !r.over.length && r.says && r.left >= 0 && r.right <= 0, `${where}: ${JSON.stringify(r)}`);
    };
    const size = p.viewportSize();
    const type = async (height) => { // открылась клавиатура
      await p.tap('#text');
      await p.setViewportSize({ ...p.viewportSize(), height });
      await p.waitForSelector('body.keys');
    };
    const ring = (on) => p.evaluate((x) => { for (const id of ['ring', 'callNote']) document.getElementById(id).hidden = !x; }, on);
    const typing = async (where) => { // набирают текст: последнее сообщение и поле ввода видны, плеер тоже
      await ring(false);
      await p.evaluate(() => addChat({ id: 900 + Math.random(), from: 'abcd', name: 'Глеб', text: 'видно?', at: Date.now() }));
      await seesLast(p);
      await ring(true);
      await check(where);
    };
    await p.evaluate(() => document.querySelector('#stage').scrollIntoView());
    await check('комната');
    await type(380);
    await typing('набор в комнате');
    await p.setViewportSize(size);
    await p.waitForSelector('body:not(.keys)');
    await p.evaluate(() => { delete Element.prototype.requestFullscreen; delete Element.prototype.webkitRequestFullscreen; document.activeElement.blur(); }); // как на iPhone
    await p.click('#fsBtn');
    await check('весь экран стоя');
    await type(380);
    await typing('набор на весь экран стоя');
    await p.setViewportSize({ width: 740, height: 360 }); // повернули
    await p.waitForSelector('body:not(.keys)');
    await check('весь экран лёжа');
    for (const size of [{ width: 667, height: 375 }, { width: 568, height: 320 }]) { // небольшие iPhone, чат растянут до предела
      await p.setViewportSize(size);
      await p.evaluate(() => setChatW(9999, false));
      await check(`весь экран лёжа, ${size.width}`);
      await type(size.height - 170);
      await check(`набор на весь экран лёжа, ${size.width}`);
      await p.setViewportSize(size);
      await p.waitForSelector('body:not(.keys)');
    }
    await p.setViewportSize({ width: 740, height: 360 });
    await type(200);
    await typing('набор на весь экран лёжа');
    await p.setViewportSize({ width: 740, height: 360 });
    await p.waitForSelector('body:not(.keys)');
    await p.click('#chatBtn');
    await check('весь экран лёжа без чата');
    await p.click('#fsBtn');
    await type(200);
    await typing('набор в комнате лёжа');
    await p.context().close();
  });

  await t.test('на весь экран: чат справа шторкой, ширина, пишется и скрывается одной кнопкой; видеозвонок двух телефонов', async () => {
    const a = await phone('Galaxy S9+ landscape');
    const b = await phone('Pixel 7');
    for (const [p, name, login] of [[a, 'Ляля', 'lyalya'], [b, 'Миша', 'misha']]) {
      await p.goto(`${app}/?room=fscall`);
      await p.waitForSelector('#inviteAuth [data-auth=register]');
      await signUp(p, login, name);
      await p.click('#go');
    }
    await a.evaluate((u) => shareUrl(u), FILM);
    await b.waitForFunction(() => document.getElementById('v').readyState > 0);
    await a.waitForSelector('#fsBtn');

    // Чат на весь экран: слева над фильмом, писать можно, одна кнопка прячет и возвращает.
    await a.click('#fsBtn');
    await a.waitForSelector('#stage.fs.chat');
    assert.ok(await a.evaluate(() => document.getElementById('chatCard').parentElement.id === 'stage'));
    const rect = () => a.evaluate(() => { const r = document.getElementById('chatCard').getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, vw: innerWidth }; });
    await a.waitForTimeout(400); // шторка доезжает
    let box = await rect();
    assert.strictEqual(Math.round(box.right), box.vw); // шторка справа
    assert.strictEqual(Math.round(box.width), 320);
    // Ширина шторки: тянется за левый край, зажимается, запоминается, стрелки и двойной клик.
    const gr = await a.locator('#chatGrip').boundingBox();
    await a.mouse.move(gr.x + gr.width / 2, gr.y + 100);
    await a.mouse.down();
    await a.mouse.move(gr.x + gr.width / 2 - 100, gr.y + 100, { steps: 5 });
    await a.mouse.up();
    assert.strictEqual(Math.round((await rect()).width), 420);
    const gr2 = await a.locator('#chatGrip').boundingBox();
    await a.mouse.move(gr2.x + 10, gr2.y + 100);
    await a.mouse.down();
    await a.mouse.move(0, gr2.y + 100, { steps: 5 }); // слишком широко: не больше 70 %
    await a.mouse.up();
    assert.strictEqual(Math.round((await rect()).width), Math.floor(box.vw * 0.7));
    await a.focus('#chatGrip');
    await a.keyboard.press('ArrowRight'); // вправо — уже
    assert.strictEqual(Math.round((await rect()).width), Math.floor(box.vw * 0.7) - 20);
    await a.dblclick('#chatGrip');
    assert.strictEqual(Math.round((await rect()).width), 320);
    await a.locator('#chatGrip').dragTo(a.locator('#v'), { targetPosition: { x: 5, y: 100 } }); // зажим снизу: в самой узкой шторке поле ввода и кнопки помещаются
    assert.ok((await rect()).width >= 260);
    const fits = await a.evaluate(() => { const r = (id) => document.getElementById(id).getBoundingClientRect(); return { text: r('text').width, over: r('mic').right - r('chatCard').right }; });
    assert.ok(fits.text > 50 && fits.over <= 0, JSON.stringify(fits));
    await a.dblclick('#chatGrip');
    const w = () => a.evaluate(() => localStorage.getItem('fsChatW'));
    assert.strictEqual(await w(), '320');
    await a.fill('#text', 'пишу из полного экрана');
    await a.click('#send');
    await b.waitForSelector('#chat .line:has-text("пишу из полного экрана")');
    await a.click('#chatBtn');
    await a.waitForSelector('#chatCard', { state: 'hidden' });
    assert.ok(await a.evaluate(() => document.getElementById('chatCard').inert)); // скрытая шторка не берёт фокус
    await b.fill('#text', 'видно?');
    await b.click('#send');
    await a.waitForSelector('#chatDot:not([hidden])'); // чат скрыт, пришло новое
    await a.click('#chatBtn');
    await a.waitForSelector('#chatCard', { state: 'visible' });
    assert.ok(await a.isHidden('#chatDot'));
    await a.click('#fsBtn');
    await a.waitForSelector('#stage:not(.fs)');
    assert.ok(await a.evaluate(() => document.getElementById('chatCard').closest('#stage') === null)); // чат вернулся на своё место

    await a.waitForFunction(() => !document.fullscreenElement); // браузер выходит из полного экрана не мгновенно

    // iPhone: настоящего полного экрана у элемента нет — сцена просто закрывает весь экран, Esc выходит.
    await a.evaluate(() => { delete Element.prototype.requestFullscreen; delete Element.prototype.webkitRequestFullscreen; });
    await a.click('#fsBtn');
    await a.waitForSelector('#stage.fs.chat');
    assert.ok(await a.evaluate(() => !document.fullscreenElement));

    // Клавиатура телефона боком: над ней видно меньше 200 px. Пока Ляля печатает, она читает, что пишет Миша, и видит фильм целиком.
    const full = a.viewportSize();
    await a.tap('#text');
    await a.setViewportSize({ width: full.width, height: 177 });
    await a.waitForSelector('body.keys');
    await a.locator('#text').pressSequentially('пишу отв');
    for (const text of ['первое сообщение', 'второе сообщение']) {
      await b.fill('#text', text);
      await b.click('#send');
      await a.waitForSelector(`#chat .line:has-text("${text}")`);
    }
    await a.waitForTimeout(400); // сообщение всплывает с анимацией
    const typing = await a.evaluate(() => {
      const r = (e) => e.getBoundingClientRect();
      const [chat, text, film, card] = ['chat', 'text', 'v', 'chatCard'].map((id) => r(document.getElementById(id)));
      const seen = [...document.querySelectorAll('#chat .line')].slice(-2).every((l) => r(l).top >= chat.top - 1 && r(l).bottom <= chat.bottom + 1);
      return { seen, draft: document.getElementById('text').value, text: text.width, below: text.bottom - innerHeight, film: [film.right - card.left, film.bottom - innerHeight] };
    });
    assert.ok(typing.seen && typing.draft === 'пишу отв' && typing.text > 200 && typing.below <= 0 && typing.film.every((x) => x <= 1), JSON.stringify(typing));
    await a.setViewportSize(full);
    await a.waitForSelector('body:not(.keys)');
    assert.strictEqual(Math.round((await rect()).width), 320); // клавиатуру убрали — ширина прежняя
    await a.fill('#text', '');
    await a.keyboard.press('Escape');
    await a.waitForSelector('#stage:not(.fs)');

    // Видеозвонок: звонит Ляля (кнопка на сцене, в том числе из полного экрана), Миша принимает.
    await a.click('#fsBtn');
    await a.waitForSelector('#stage.fs');
    await a.click('#stageBar .callGo');
    await b.waitForSelector('#ring:not([hidden])');
    assert.match(await b.textContent('#ringWho'), /Ляля/);
    await b.click('#ringYes');
    for (const p of [a, b]) {
      await p.waitForFunction(() => document.querySelectorAll('#callTiles .cTile').length === 2);
      await p.waitForFunction(() => [...document.querySelectorAll('#callTiles .cTile:not(.me) video')].every((v) => v.videoWidth > 0), null, { timeout: 15000 });
    }
    await a.click('#micBtn');
    assert.ok(await a.evaluate(() => document.getElementById('micBtn').classList.contains('off')));
    await a.click('#hangBtn');
    await b.waitForFunction(() => document.querySelectorAll('#callTiles .cTile').length === 1); // у Миши осталось только своё окошко
    await b.click('#hangBtn');
    assert.strictEqual(await b.locator('#callTiles .cTile').count(), 0);
    await a.context().close();
    await b.context().close();
  });
});
