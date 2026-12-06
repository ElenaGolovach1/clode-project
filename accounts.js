// Аккаунты: номер телефона (с SMS-кодом), пароль, имя в чате и фото. Хранятся в Supabase (Postgres через его REST API, без зависимостей),
// а без SUPABASE_URL/SUPABASE_KEY — в памяти (локальный запуск и тесты).
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const BASE = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const KEY = process.env.SUPABASE_KEY;
const remote = Boolean(BASE && KEY);
// На Render без базы аккаунты стирались бы при каждом обновлении сайта — там регистрацию не включаем.
const enabled = remote || !process.env.RENDER;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOGIN = /^[a-z0-9_]{3,20}$/;
// Номер телефона — это и есть логин: 'p' + цифры номера. Уникальность логина в базе даёт «один номер — один аккаунт», таблицу менять не нужно.
const PHONE = /^\+[1-9]\d{7,14}$/;
const PHONE_HINT = 'Номер — в международном формате, например +7 999 123-45-67';
const phoneNorm = (s) => {
  const t = String(s || '').replace(/[\s().-]/g, '');
  const n = /^\d/.test(t) ? '+' + t : t;
  return PHONE.test(n) ? n : null;
};
const loginOf = (phone) => 'p' + phone.slice(1);
// Что человек ввёл в поле «номер или логин»: номер превращаем в логин, старый логин оставляем как есть (аккаунты до перехода на телефоны).
const idOf = (s) => {
  const t = String(s || '').trim().toLowerCase();
  if (!/^[+\d][\d\s().-]*$/.test(t)) return t;
  const phone = phoneNorm(t);
  return phone ? loginOf(phone) : '';
};
const showLogin = (login) => (/^p\d{8,15}$/.test(login) ? '+' + login.slice(1) : login);

// SMS-код: Twilio Verify сам делает код, шлёт его и считает попытки. Без ключей локально (не на Render с базой) принимается код 000000.
const twilio = () => {
  const { TWILIO_ACCOUNT_SID: sid, TWILIO_AUTH_TOKEN: tok, TWILIO_VERIFY_SID: svc } = process.env;
  return sid && tok && svc ? { sid, tok, svc } : null;
};
async function verify(path, form) {
  const t = twilio();
  const r = await fetch(`https://verify.twilio.com/v2/Services/${t.svc}/${path}`, {
    method: 'POST',
    headers: { authorization: 'Basic ' + Buffer.from(`${t.sid}:${t.tok}`).toString('base64'), 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form),
    signal: AbortSignal.timeout(8000),
  });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
const sms = {
  ready: () => Boolean(twilio()) || !remote,
  start: async (phone) => {
    if (!twilio()) return 'ok';
    const r = await verify('Verifications', { To: phone, Channel: 'sms' });
    if (r.status === 429) return 'limit';
    if (r.status === 400) return 'bad'; // Twilio: такого номера не бывает
    if (r.status >= 300) throw new Error(`twilio ${r.status}: ${r.body.code || ''}`);
    return 'ok';
  },
  check: async (phone, code) => {
    if (!twilio()) return String(code) === '000000';
    return (await verify('VerificationCheck', { To: phone, Code: String(code || '').replace(/\D/g, '').slice(0, 10) })).body.status === 'approved';
  },
};
const COLS = 'id,login,name,avatar_v,recovery';
const AVATAR_MAX = 150 * 1024;

// Новые ключи Supabase (sb_secret_…) идут только в apikey, старый service_role (JWT) — ещё и в Authorization.
const HEADERS = { apikey: KEY, 'content-type': 'application/json', ...(KEY && !KEY.startsWith('sb_') && { authorization: `Bearer ${KEY}` }) };

async function rest(method, query, body) {
  try {
    return await call(method, query, body);
  } catch (e) {
    // Колонку recovery добавляют руками (alter table): пока её нет, этот запрос повторяем без неё —
    // вход и регистрация работают, а восстановление включится само, как только колонка появится.
    if (!/recovery/.test(e.message)) throw e;
    console.error('в базе нет колонки recovery: alter table public.users add column recovery text;');
    const { recovery, ...others } = body || {};
    if (body && !Object.keys(others).length) throw e; // запрос был только про код
    return call(method, query.replace(',recovery', ''), body && others);
  }
}
async function call(method, query, body, table = 'users', prefer = 'return=representation') {
  const r = await fetch(`${BASE}/rest/v1/${table}${query}`, {
    method,
    headers: { ...HEADERS, ...(method !== 'GET' && { prefer }) },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (r.status === 409) return null; // логин занят (unique)
  if (!r.ok) throw new Error(`supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

const mem = new Map(); // id -> пользователь, когда базы нет
// Наружу — без хэшей; has_code: есть ли код восстановления.
const pub = (u) => u && { id: u.id, login: showLogin(u.login), name: u.name, avatar_v: u.avatar_v, has_code: Boolean(u.recovery) };

// id и логин в запросы попадают только после проверки UUID / LOGIN.
const db = remote ? {
  byLogin: async (login) => (await rest('GET', `?login=eq.${login}&select=${COLS},pass`))[0] || null,
  byId: async (id) => (await rest('GET', `?id=eq.${id}&select=${COLS}`))[0] || null,
  create: async (u) => (await rest('POST', `?select=${COLS}`, u))?.[0] || null,
  update: async (id, f) => (await rest('PATCH', `?id=eq.${id}&select=${COLS}`, f))[0] || null,
  avatar: async (id) => (await rest('GET', `?id=eq.${id}&select=avatar`))[0]?.avatar || null,
  remove: (id) => rest('DELETE', `?id=eq.${id}&select=id`),
} : {
  byLogin: async (login) => {
    const u = [...mem.values()].find((x) => x.login === login);
    return u ? { ...u } : null;
  },
  byId: async (id) => (mem.has(id) ? { ...mem.get(id) } : null),
  create: async (u) => {
    if ([...mem.values()].some((x) => x.login === u.login)) return null;
    const x = { id: crypto.randomUUID(), avatar_v: 0, avatar: null, recovery: null, ...u };
    mem.set(x.id, x);
    return { ...x };
  },
  update: async (id, f) => (mem.has(id) ? { ...Object.assign(mem.get(id), f) } : null),
  avatar: async (id) => mem.get(id)?.avatar || null,
  remove: async (id) => mem.delete(id),
};

// Пароль: scrypt с солью, сравнение за постоянное время.
async function hashPass(pw) {
  const salt = crypto.randomBytes(16);
  return `s1$${salt.toString('base64')}$${(await scrypt(pw, salt, 32)).toString('base64')}`;
}
async function checkPass(pw, stored) {
  const [, salt, h] = stored.split('$');
  return crypto.timingSafeEqual(await scrypt(pw, Buffer.from(salt, 'base64'), 32), Buffer.from(h, 'base64'));
}
const DUMMY = hashPass('dummy-password'); // для несуществующего логина проверка идёт так же долго

// Код восстановления: 16 знаков из 32 (80 бит, подобрать нельзя), без похожих 0/O и 1/I. Хранится только хэш, как пароль.
const CODE_ABC = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () => Array.from({ length: 16 }, (_, i) => (i && i % 4 === 0 ? '-' : '') + CODE_ABC[crypto.randomInt(32)]).join('');
const hashCode = (code) => hashPass(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''));
const checkCode = (code, stored) => checkPass(String(code || '').toUpperCase().replace(/[^A-Z0-9]/g, ''), stored);

// Вход хранится в подписанной cookie: id.срок.подпись. Секрет выводится из ключа базы, чтобы пережить перезапуск.
// shortcut: «Выйти» стирает cookie только в этом браузере, украденную cookie до срока не отозвать; нужна таблица сессий, если понадобится «выйти везде».
const SECRET = process.env.SESSION_SECRET || (KEY ? crypto.createHmac('sha256', KEY).update('hiki-session').digest() : crypto.randomBytes(32));
const DAYS = 90;
const mac = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
function uidFrom(req) {
  const m = /(?:^|;\s*)hiki=([^;]+)/.exec(req.headers.cookie || '');
  const [id, exp, sig] = m ? m[1].split('.') : [];
  if (!sig || !UUID.test(id) || !(+exp > Date.now())) return null;
  const want = mac(`${id}.${exp}`);
  return sig.length === want.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(want)) ? id : null;
}
function setSession(req, res, id) {
  const exp = Date.now() + DAYS * 864e5;
  const v = id ? `${id}.${exp}.${mac(`${id}.${exp}`)}` : '';
  const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
  res.setHeader('set-cookie', `hiki=${v}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${id ? DAYS * 86400 : 0}${secure}`);
}

// Комнатам имя и фото нужны сразу, без похода в базу.
const cache = new Map(); // id -> { name, avatar_v } или null (аккаунт удалён)
function remember(u) {
  if (cache.size > 5000) cache.clear();
  if (u) cache.set(u.id, { name: u.name, avatar_v: u.avatar_v });
  return u;
}
const cached = (id) => cache.get(id);
async function load(id) {
  const u = await db.byId(id);
  if (!u) cache.set(id, null);
  return remember(u);
}
const avatarUrl = (id, u) => (u?.avatar_v ? `/avatar/${id}.jpg?v=${u.avatar_v}` : '');

// Подбор пароля: не больше 10 попыток за 10 минут с одного адреса и на один логин.
const tries = new Map();
function tooMany(key, max = 10) {
  const now = Date.now();
  let t = tries.get(key);
  if (!t || t.until < now) tries.set(key, (t = { n: 0, until: now + 10 * 60e3 }));
  if (tries.size > 10000) { // не clear(): иначе 10 000 мусорных запросов обнуляли бы счётчик подбора пароля
    for (const [k, x] of tries) if (x.until < now) tries.delete(k);
    for (const k of tries.keys()) { if (tries.size <= 8000) break; if (k !== key) tries.delete(k); }
  }
  return ++t.n > max;
}
// Перед Render стоит Cloudflare: он сам ставит настоящий адрес зрителя, подделать заголовок снаружи нельзя.
const ipOf = (req) => req.headers['cf-connecting-ip'] || req.socket.remoteAddress;

const avatars = new Map(); // id -> Buffer: аватарки в чате не ходят каждый раз в базу
const json = (res, code, obj) => res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(obj));
const fail = (res, code, error) => json(res, code, { error });
const TAKEN = 'Этот номер уже зарегистрирован. Войдите.';
const cleanName = (s) => String(s || '').replace(/\p{C}/gu, '').trim().slice(0, 24);

function readRaw(req, res, max, done) {
  const parts = [];
  let size = 0;
  req.on('data', (c) => {
    size += c.length;
    if (size <= max) return parts.push(c);
    req.removeAllListeners('data');
    if (!res.headersSent) res.writeHead(413, { connection: 'close' }).end();
    res.on('finish', () => req.destroy());
  });
  req.on('end', () => { if (!res.headersSent) done(Buffer.concat(parts)); });
}

function route(req, res, u) {
  const avatar = req.method === 'GET' && /^\/avatar\/([0-9a-f-]{36})\.jpg$/.exec(u.pathname);
  if (avatar) {
    const id = avatar[1];
    if (!UUID.test(id)) return res.writeHead(404).end();
    const send = (b) => (b
      ? res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=31536000, immutable', 'x-content-type-options': 'nosniff' }).end(b)
      : res.writeHead(404, { 'cache-control': 'no-cache' }).end());
    if (avatars.has(id)) return send(avatars.get(id));
    if (cache.get(id) === null || tooMany(`ava:${ipOf(req)}`, 300)) return send(null); // удалённый аккаунт или перебор адресов
    db.avatar(id).then((a) => {
      const b = a && Buffer.from(a, 'base64');
      if (avatars.size > 300) avatars.clear();
      if (b) avatars.set(id, b);
      send(b);
    }, (e) => { console.error('аватарка:', e.message); res.writeHead(502).end(); });
    return;
  }

  const uid = uidFrom(req);
  const p = u.pathname;
  const done = (user, extra) => json(res, 200, { user: { ...pub(user), ava: avatarUrl(user.id, user) }, ...extra });
  const oops = (e) => {
    console.error('аккаунт:', e.message, e.cause?.code || ''); // подробности ошибки базы — только в лог, наружу не отдаём
    if (!res.headersSent) json(res, 502, { error: 'Сервер аккаунтов не отвечает. Попробуйте через минуту.' });
  };

  if (req.method === 'GET' && p === '/api/me') {
    if (!uid) return json(res, 200, { enabled, user: null });
    load(uid).then((user) => {
      if (!user) setSession(req, res, null);
      json(res, 200, { enabled, user: user && { ...pub(user), ava: avatarUrl(uid, user) } });
    }, (e) => { console.error('аккаунт:', e.message); json(res, 200, { enabled, user: null, down: true }); });
    return;
  }
  if (req.method !== 'POST' && req.method !== 'DELETE') return res.writeHead(404).end();
  if (!enabled) return fail(res, 503, 'Регистрация пока выключена');
  // Чужой сайт не пришлёт сюда JSON или image/jpeg без разрешения браузера (CORS), а cookie у нас SameSite=Lax.
  const type = req.headers['content-type'] || '';

  if (p === '/api/avatar' && req.method === 'POST') {
    if (!uid) return fail(res, 401, 'Войдите в аккаунт');
    if (type !== 'image/jpeg') return fail(res, 415, 'Нужно фото JPEG');
    return readRaw(req, res, AVATAR_MAX, (b) => {
      if (b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return fail(res, 400, 'Это не фото JPEG');
      db.byId(uid)
        .then((cur) => cur && db.update(uid, { avatar: b.toString('base64'), avatar_v: cur.avatar_v + 1 }))
        .then((user) => {
          if (!user) return fail(res, 401, 'Аккаунт не найден');
          avatars.set(uid, b);
          done(remember(user));
        }, oops);
    });
  }

  if (!type.startsWith('application/json')) return fail(res, 415, 'Нужен JSON');
  readRaw(req, res, 4096, (raw) => {
    let b;
    try { b = JSON.parse(raw.toString('utf8') || '{}'); } catch { return fail(res, 400, 'Неверный запрос'); }
    const login = idOf(b.login);
    const pass = String(b.password || '');

    const badPass = pass.length < 8 || pass.length > 128;
    // Шаг 1 регистрации: отправить SMS-код на номер (если номер уже занят — сразу говорим об этом).
    if (p === '/api/phone') {
      const phone = phoneNorm(b.phone);
      if (!phone) return fail(res, 400, PHONE_HINT);
      if (!sms.ready()) return fail(res, 503, 'Регистрация по SMS пока не настроена');
      if (tooMany(`sms:${ipOf(req)}`, 10) || tooMany(`smsn:${phone}`, 3)) return fail(res, 429, 'Слишком много кодов. Подождите 10 минут.');
      return db.byLogin(loginOf(phone))
        .then(async (user) => {
          if (user) return fail(res, 409, TAKEN);
          const r = await sms.start(phone);
          if (r === 'bad') return fail(res, 400, PHONE_HINT);
          if (r === 'limit') return fail(res, 429, 'Слишком много кодов. Подождите 10 минут.');
          json(res, 200, { sent: true });
        })
        .catch(oops);
    }
    // Шаг 2: код из SMS + пароль. Номер уникален, второй аккаунт на него не создать.
    if (p === '/api/register') {
      const phone = phoneNorm(b.phone);
      if (!phone) return fail(res, 400, PHONE_HINT);
      if (badPass) return fail(res, 400, 'Пароль — от 8 до 128 символов');
      if (!sms.ready()) return fail(res, 503, 'Регистрация по SMS пока не настроена');
      if (tooMany(`reg:${ipOf(req)}`) || tooMany(`regn:${phone}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      const code = newCode();
      return sms.check(phone, b.sms)
        .then((ok) => (ok ? Promise.all([hashPass(pass), hashCode(code)]) : null))
        .then((hashes) => hashes && db.create({ login: loginOf(phone), pass: hashes[0], recovery: hashes[1], name: cleanName(b.name) || 'Гость' }).then((user) => user || 'taken'))
        .then((user) => {
          if (!user) return fail(res, 400, 'Неверный или просроченный код из SMS');
          if (user === 'taken') return fail(res, 409, TAKEN);
          setSession(req, res, user.id);
          done(remember(user), user.recovery ? { code } : {}); // код показываем один раз (и только если он сохранился)
        }, oops);
    }
    // Забыл пароль: логин + код восстановления → новый пароль. Код одноразовый: взамен выдаём новый.
    if (p === '/api/reset') {
      if (badPass) return fail(res, 400, 'Новый пароль — от 8 до 128 символов');
      if (tooMany(`ip:${ipOf(req)}`) || tooMany(`login:${login}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return (LOGIN.test(login) ? db.byLogin(login) : Promise.resolve(null))
        .then(async (user) => {
          const good = await checkCode(b.code, user?.recovery || await DUMMY);
          if (!user?.recovery || !good) return fail(res, 401, 'Неверный номер или код восстановления');
          const code = newCode();
          const [hash, recovery] = await Promise.all([hashPass(pass), hashCode(code)]);
          const saved = await db.update(user.id, { pass: hash, recovery });
          if (!saved) return fail(res, 401, 'Аккаунт не найден');
          setSession(req, res, user.id);
          done(remember(saved), saved.recovery ? { code } : {});
        })
        .catch(oops);
    }
    if (p === '/api/login') {
      if (tooMany(`ip:${ipOf(req)}`) || tooMany(`login:${login}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return (LOGIN.test(login) ? db.byLogin(login) : Promise.resolve(null))
        .then(async (user) => {
          const good = await checkPass(pass, user?.pass || await DUMMY);
          if (!user || !good) return fail(res, 401, 'Неверный номер или пароль');
          setSession(req, res, user.id);
          done(remember(user));
        })
        .catch(oops);
    }
    if (p === '/api/logout') {
      setSession(req, res, null);
      return res.writeHead(204).end();
    }
    if (!uid) return fail(res, 401, 'Войдите в аккаунт');
    // Новый код — только с паролем: иначе укравший cookie сделал бы себе код и сменил пароль.
    if (p === '/api/code') {
      if (tooMany(`code:${uid}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return db.byId(uid)
        .then(async (cur) => {
          if (!cur) return fail(res, 401, 'Аккаунт не найден');
          const full = await db.byLogin(cur.login);
          if (!full || !(await checkPass(pass, full.pass))) return fail(res, 401, 'Неверный пароль');
          const code = newCode();
          const saved = await db.update(uid, { recovery: await hashCode(code) });
          if (!saved?.recovery) return fail(res, 503, 'Восстановление пароля пока недоступно');
          done(remember(saved), { code });
        })
        .catch(oops);
    }
    if (p === '/api/profile') {
      const name = cleanName(b.name);
      if (!name) return fail(res, 400, 'Имя не может быть пустым');
      return db.update(uid, { name }).then((user) => (user ? done(remember(user)) : fail(res, 401, 'Аккаунт не найден')), oops);
    }
    if (p === '/api/account' && req.method === 'DELETE') {
      return db.remove(uid).then(() => {
        cache.set(uid, null);
        avatars.delete(uid);
        setSession(req, res, null);
        res.writeHead(204).end();
      }, oops);
    }
    fail(res, 404, 'Нет такого действия');
  });
}

// Бесплатная база Supabase засыпает после недели без запросов — раз в день её трогаем.
const ping = () => remote && rest('GET', '?select=id&limit=1').catch((e) => console.error('база не ответила:', e.message));

// Смотреть только с аккаунтом — когда аккаунты в настоящей базе. В памяти (локально, тесты) они пропадают при перезапуске, там не требуем.
// Для отзывов (reviews.js): та же база, лимиты и разбор запросов.
const table = remote ? (name, method, query, body, prefer) => call(method, query, body, name, prefer) : null;
module.exports = { route, uidFrom, cached, load, avatarUrl, enabled, ping, ipOf, tooMany, readRaw, json, fail, table, required: remote };
