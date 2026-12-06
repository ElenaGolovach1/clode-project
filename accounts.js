// Аккаунты: логин, пароль, имя в чате и фото. Хранятся в Supabase (Postgres через его REST API, без зависимостей),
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
const COLS = 'id,login,name,avatar_v,recovery,profiles';
const AVATAR_MAX = 150 * 1024;

// Новые ключи Supabase (sb_secret_…) идут только в apikey, старый service_role (JWT) — ещё и в Authorization.
const HEADERS = { apikey: KEY, 'content-type': 'application/json', ...(KEY && !KEY.startsWith('sb_') && { authorization: `Bearer ${KEY}` }) };

// Колонки recovery и profiles добавляют руками (alter table): пока колонки нет, запрос повторяем без неё —
// вход и регистрация работают, а возможность включится сама, как только колонка появится.
async function rest(method, query, body, skip = []) {
  try {
    return await call(method, query.replace(new RegExp(skip.map((c) => `,${c}`).join('|') || '$^', 'g'), ''), body && Object.fromEntries(Object.entries(body).filter(([k]) => !skip.includes(k))));
  } catch (e) {
    const col = ['recovery', 'profiles'].find((c) => !skip.includes(c) && new RegExp(c).test(e.message));
    if (!col) throw e;
    console.error(`в базе нет колонки ${col}: alter table public.users add column ${col} ${col === 'profiles' ? "jsonb not null default '[]'::jsonb" : 'text'};`);
    if (body && !Object.keys(body).filter((k) => k !== col && !skip.includes(k)).length) throw e; // запрос был только про эту колонку
    return rest(method, query, body, [...skip, col]);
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
// Профили: основной — сам аккаунт (id 0), остальные хранятся списком в users.profiles: [{ id: 1..9, n: имя, c: цвет 0–7 }].
const MAX_EXTRA = 4;
const PROFILE_COLORS = 8;
const cleanProfiles = (x) => (Array.isArray(x) ? x : []).filter((q) => q && Number.isInteger(q.id) && q.id >= 1 && q.id <= 9 && typeof q.n === 'string' && q.n)
  .slice(0, MAX_EXTRA).map((q) => ({ id: q.id, n: q.n.slice(0, 24), c: Number.isInteger(q.c) && q.c >= 0 && q.c < PROFILE_COLORS ? q.c : 0 }));
const pub = (u) => u && { id: u.id, login: u.login, name: u.name, avatar_v: u.avatar_v, has_code: Boolean(u.recovery), profiles: cleanProfiles(u.profiles) };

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
  if (u) cache.set(u.id, { name: u.name, avatar_v: u.avatar_v, profiles: cleanProfiles(u.profiles) });
  return u;
}
const cached = (id) => cache.get(id);
// Профиль, под которым человек сидит в комнате и пишет отзывы: проверяем по аккаунту, а не верим браузеру.
// p — id профиля из запроса (пусто или 0 — основной); null, если такого профиля нет.
function profileOf(uid, p) {
  const u = cache.get(uid);
  if (!u) return null;
  const id = p === undefined || p === null || p === '' ? 0 : Number(p);
  if (id === 0) return { id: 0, name: u.name, color: 0, main: true, avatar_v: u.avatar_v };
  const q = Number.isInteger(id) && u.profiles.find((x) => x.id === id);
  return q ? { id, name: q.n, color: q.c, main: false, avatar_v: 0 } : null;
}
const profileCleanup = []; // что убрать при удалении профиля (отзывы): подключает reviews.js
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
const TAKEN = 'Аккаунт с таким именем уже занят';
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
  // Пока человек печатает логин при регистрации: свободен ли он.
  if (req.method === 'GET' && p === '/api/check') {
    const login = String(u.searchParams.get('login') || '').trim().toLowerCase();
    if (!LOGIN.test(login)) return json(res, 200, { free: false, error: 'Логин: латинские буквы, цифры и _, от 3 до 20 символов' });
    if (tooMany(`chk:${ipOf(req)}`, 120)) return fail(res, 429, 'Слишком много проверок. Подождите 10 минут.');
    return db.byLogin(login).then((user) => json(res, 200, user ? { free: false, error: TAKEN } : { free: true }), oops);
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
    const login = String(b.login || '').trim().toLowerCase();
    const pass = String(b.password || '');

    const badPass = pass.length < 8 || pass.length > 128;
    if (p === '/api/register') {
      if (!LOGIN.test(login)) return fail(res, 400, 'Логин: латинские буквы, цифры и _, от 3 до 20 символов');
      if (badPass) return fail(res, 400, 'Пароль — от 8 до 128 символов');
      if (tooMany(`reg:${ipOf(req)}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      const code = newCode();
      return Promise.all([hashPass(pass), hashCode(code)])
        .then(([hash, recovery]) => db.create({ login, pass: hash, recovery, name: cleanName(b.name) || login }))
        .then((user) => {
          if (!user) return fail(res, 409, TAKEN);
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
          if (!user?.recovery || !good) return fail(res, 401, 'Неверный логин или код восстановления');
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
          if (!user || !good) return fail(res, 401, 'Неверный логин или пароль');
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
    // Профили внутри аккаунта: добавить (или изменить, если есть id) и удалить. Основной профиль — сам аккаунт, его не удалить.
    if (p === '/api/profiles') {
      return db.byId(uid).then(async (cur) => {
        if (!cur) return fail(res, 401, 'Аккаунт не найден');
        const list = cleanProfiles(cur.profiles);
        let next, made;
        if (req.method === 'DELETE') {
          if (!list.some((q) => q.id === b.id)) return fail(res, 404, 'Профиль не найден');
          next = list.filter((q) => q.id !== b.id);
          await Promise.all(profileCleanup.map((f) => f(uid, b.id)));
        } else {
          const name = cleanName(b.name);
          if (!name) return fail(res, 400, 'Имя не может быть пустым');
          if (!Number.isInteger(b.color) || b.color < 0 || b.color >= PROFILE_COLORS) return fail(res, 400, 'Выберите цвет');
          if (b.id === undefined) { // новый
            const id = [1, 2, 3, 4, 5, 6, 7, 8, 9].find((i) => !list.some((q) => q.id === i));
            if (list.length >= MAX_EXTRA) return fail(res, 400, `Не больше ${MAX_EXTRA + 1} профилей`);
            next = [...list, { id, n: name, c: b.color }];
            made = id;
          } else {
            if (!list.some((q) => q.id === b.id)) return fail(res, 404, 'Профиль не найден');
            next = list.map((q) => (q.id === b.id ? { id: q.id, n: name, c: b.color } : q));
            made = b.id;
          }
        }
        const saved = await db.update(uid, { profiles: next });
        if (!saved) return fail(res, 401, 'Аккаунт не найден');
        done(remember({ ...saved, profiles: next }), { profile: made });
      }).catch((e) => (/profiles/.test(e.message) ? fail(res, 503, 'Профили пока не включены') : oops(e)));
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
module.exports = { route, uidFrom, cached, profileOf, profileCleanup, load, avatarUrl, enabled, ping, ipOf, tooMany, readRaw, json, fail, table, required: remote };
