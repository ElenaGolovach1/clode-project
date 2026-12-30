// Аккаунты: номер телефона (подтверждается в Telegram-боте), пароль, имя в чате и фото. Хранятся в Supabase (Postgres через его REST API, без зависимостей),
// а без SUPABASE_URL/SUPABASE_KEY — в памяти (локальный запуск и тесты).
const crypto = require('node:crypto');
const { promisify } = require('node:util');
const scrypt = promisify(crypto.scrypt);

const BASE = process.env.SUPABASE_URL?.replace(/\/+$/, '');
const KEY = process.env.SUPABASE_KEY;
const remote = Boolean(BASE && KEY);
// На Render без базы аккаунты стирались бы при каждом обновлении сайта — там регистрацию не включаем.
const enabled = remote || !process.env.RENDER;
if (!enabled) console.error('ВНИМАНИЕ: нет SUPABASE_URL/SUPABASE_KEY — регистрация и вход выключены, фильмы открыты всем.');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const LOGIN = /^[a-z0-9_]{3,20}$/;
// Номер телефона — это и есть логин: 'p' + цифры номера. Уникальность логина в базе даёт «один номер — один аккаунт», таблицу менять не нужно.
const PHONE = /^\+[1-9]\d{7,14}$/;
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

const COLS = 'id,login,name,avatar_v,recovery,nick,pass'; // наружу уходит только то, что выбирает pub()
// Ник — уникальное публичное имя (по нему находят друзей); телефон-логин никому не показывается.
const NICK = /^[a-z0-9_]{3,20}$/;
const nickOf = (s) => String(s ?? '').trim().toLowerCase().replace(/^@/, '');
const BAD_NICK = 'Ник — от 3 до 20 знаков: латинские буквы, цифры и _';
const NICK_TAKEN = 'Этот ник занят';
// Чтобы никто не назвался администрацией; у уже занявших такие ники ничего не меняется.
const RESERVED = new Set(['admin', 'administrator', 'support', 'hiki', 'root', 'moderator', 'system', 'official']);
const nickError = (nick) => (!NICK.test(nick) ? BAD_NICK : RESERVED.has(nick) ? 'Этот ник нельзя использовать' : '');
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
  // 409 = логин занят (unique) только при создании аккаунта; в остальных таблицах это настоящая ошибка (например, ответ на удалённый отзыв).
  if (r.status === 409 && table === 'users' && method === 'POST') return null;
  if (!r.ok) throw new Error(`supabase ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}

const mem = new Map(); // id -> пользователь, когда базы нет
// Наружу — без хэшей; has_code: есть ли код восстановления.
const pub = (u) => u && { id: u.id, name: u.name, avatar_v: u.avatar_v, nick: u.nick || null, has_code: Boolean(u.recovery) };

// id и логин в запросы попадают только после проверки UUID / LOGIN.
const db = remote ? {
  byLogin: async (login) => (await rest('GET', `?login=eq.${login}&select=${COLS}`))[0] || null,
  byNickFull: async (nick) => (await rest('GET', `?nick=eq.${nick}&select=${COLS}`))[0] || null,
  byId: async (id) => (await rest('GET', `?id=eq.${id}&select=${COLS}`))[0] || null,
  create: async (u) => (await rest('POST', `?select=${COLS}`, u))?.[0] || null,
  update: async (id, f) => (await rest('PATCH', `?id=eq.${id}&select=${COLS}`, f))[0] || null,
  byNick: async (nick) => (await rest('GET', `?nick=eq.${nick}&select=id`))[0]?.id || null,
  setNick: async (id, nick) => {
    try { return (await rest('PATCH', `?id=eq.${id}&select=${COLS}`, { nick }))[0] || null; } catch (e) {
      if (/supabase 409/.test(e.message)) return 'taken'; // уникальный индекс users_nick_key
      throw e;
    }
  },
  avatar: async (id) => (await rest('GET', `?id=eq.${id}&select=avatar`))[0]?.avatar || null,
  remove: (id) => rest('DELETE', `?id=eq.${id}&select=id`),
  // Колонка seen (когда заходили в последний раз) добавляется руками; без неё эти запросы падают с 400, и ничего не замораживается и не удаляется.
  touch: (id) => call('PATCH', `?id=eq.${id}&select=id`, { seen: new Date().toISOString() }),
  stale: (before, limit) => call('GET', `?seen=lt.${encodeURIComponent(new Date(before).toISOString())}&select=id,nick&order=seen.asc&limit=${limit}`),
} : {
  byLogin: async (login) => {
    const u = [...mem.values()].find((x) => x.login === login);
    return u ? { ...u } : null;
  },
  byNickFull: async (nick) => {
    const u = [...mem.values()].find((x) => x.nick === nick);
    return u ? { ...u } : null;
  },
  byId: async (id) => (mem.has(id) ? { ...mem.get(id) } : null),
  create: async (u) => {
    if ([...mem.values()].some((x) => x.login === u.login || (u.nick && x.nick === u.nick))) return null;
    const x = { id: crypto.randomUUID(), avatar_v: 0, avatar: null, recovery: null, nick: null, seen: Date.now(), ...u };
    mem.set(x.id, x);
    return { ...x };
  },
  update: async (id, f) => (mem.has(id) ? { ...Object.assign(mem.get(id), f) } : null),
  byNick: async (nick) => [...mem.values()].find((x) => x.nick === nick)?.id || null,
  setNick: async (id, nick) => {
    if (!mem.has(id)) return null;
    if ([...mem.values()].some((x) => x.nick === nick && x.id !== id)) return 'taken';
    return { ...Object.assign(mem.get(id), { nick }) };
  },
  avatar: async (id) => mem.get(id)?.avatar || null,
  remove: async (id) => mem.delete(id),
  touch: async (id) => { if (mem.has(id)) mem.get(id).seen = Date.now(); },
  stale: async (before, limit) => [...mem.values()].filter((x) => x.seen < before).sort((x, y) => x.seen - y.seen).slice(0, limit).map(({ id, nick }) => ({ id, nick })),
};

// Вход и восстановление: логин человека — его ник. Номер в то же поле принимаем только для старых аккаунтов (до ников, и чтобы они выбрали себе ник).
async function findForLogin(raw) {
  const nick = nickOf(raw);
  const user = NICK.test(nick) ? await db.byNickFull(nick) : null;
  const login = idOf(raw);
  return user || (LOGIN.test(login) ? db.byLogin(login) : null);
}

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

// Вход хранится в подписанной cookie: id.срок.метка.подпись. Секрет выводится из ключа базы, чтобы пережить перезапуск.
// Метка — от хэша пароля: новый пароль отменяет вход на всех устройствах, и украденная cookie перестаёт работать.
// shortcut: «Выйти» стирает cookie только в этом браузере; нужна таблица сессий, если понадобится закрывать входы по одному.
const SECRET = process.env.SESSION_SECRET || (KEY ? crypto.createHmac('sha256', KEY).update('hiki-session').digest() : crypto.randomBytes(32));
const DAYS = 90;
const mac = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
// Длину сравниваем у буферов, а не у строк: иначе не-ASCII символ в заголовке ронял timingSafeEqual.
const same = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
function uidFrom(req) {
  const m = /(?:^|;\s*)hiki=([^;]+)/.exec(req.headers.cookie || '');
  const [id, exp, tag, sig] = m ? m[1].split('.') : [];
  if (!sig || !UUID.test(id) || !(+exp > Date.now()) || !same(sig, mac(`${id}.${exp}.${tag}`))) return null;
  const u = cache.get(id); // undefined — базу ещё не спрашивали (это делает handle в server.js) или она не отвечает: верим подписи
  return u === undefined || u?.tag === tag ? id : null;
}
const tagOf = (u) => mac(`pw:${u.pass}`).slice(0, 16);
function setSession(req, res, user) {
  const v = user ? `${user.id}.${Date.now() + DAYS * 864e5}.${tagOf(user)}` : '';
  const secure = req.headers['x-forwarded-proto'] === 'https' || process.env.RENDER ? '; Secure' : '';
  res.setHeader('set-cookie', `hiki=${v && `${v}.${mac(v)}`}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${user ? DAYS * 86400 : 0}${secure}`);
}

// Подтверждение номера через Telegram-бота: человек открывает ссылку на бота и жмёт «Поделиться номером» — Telegram сам
// отдаёт его настоящий номер. Без SMS и без платных сервисов. Нужен бот из @BotFather: токен в TELEGRAM_BOT_TOKEN (только на сервере).
const botToken = () => (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const HOOK_SECRET = () => process.env.TELEGRAM_WEBHOOK_SECRET || mac('tg-hook');
async function tgCall(method, body) {
  const file = body instanceof FormData; // тип содержимого для неё ставит сам fetch
  const r = await fetch(`https://api.telegram.org/bot${botToken()}/${method}`, {
    method: 'POST', ...(file ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), signal: AbortSignal.timeout(8000),
  });
  const d = await r.json().catch(() => ({}));
  if (!d.ok) throw new Error(`telegram ${method}: ${d.description || r.status}`);
  return d.result;
}
// Имя бота и адрес вебхука узнаём один раз; не вышло — в следующий раз попробуем снова.
let botReady;
function bot() {
  if (!botToken()) return Promise.reject(new Error('нет TELEGRAM_BOT_TOKEN'));
  botReady ||= (async () => {
    const me = await tgCall('getMe', {});
    const base = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
    if (!base) throw new Error('нет адреса сайта: задайте PUBLIC_URL');
    await tgCall('setWebhook', { url: `${base}/api/tg/hook`, secret_token: HOOK_SECRET(), allowed_updates: ['message'] });
    return me.username;
  })().catch((e) => { botReady = null; throw e; });
  return botReady;
}
const startBot = () => botToken() && bot().catch((e) => console.error('бот Telegram:', e.message));
// Жалоба из открытой комнаты: бот пишет владельцу сайта, фото или голосовое прикладывает файлом. В логе сервера она остаётся в любом случае.
const adminId = () => (process.env.TELEGRAM_ADMIN_ID || '').trim();
function report(raw, media) {
  const lines = raw.map((l) => l.replace(/\s+/g, ' ')); // своих строк в жалобу никто не допишет
  console.log(lines.join(' · '));
  const chat = adminId();
  if (!botToken() || !chat) return;
  const text = lines.join('\n');
  const form = media?.buf && new FormData();
  if (form) {
    form.append('chat_id', chat);
    form.append('caption', text);
    form.append('document', new Blob([media.buf], { type: media.type }), `${media.kind}.${media.type.split('/')[1]}`);
  }
  (form ? tgCall('sendDocument', form) : tgCall('sendMessage', { chat_id: chat, text })).catch((e) => console.error('жалоба не дошла в Telegram:', e.message));
}

// Ожидающие подтверждения: токен (его знает только открытая страница) -> { until, from, phone, taken }. Живут 10 минут, в памяти.
const pending = new Map();
const TG_MINUTES = 10;
function tgStart() {
  const now = Date.now();
  if (pending.size > 5000) for (const [k, t] of pending) if (t.until < now) pending.delete(k);
  if (pending.size > 8000) pending.clear();
  const token = crypto.randomBytes(16).toString('base64url');
  pending.set(token, { until: now + TG_MINUTES * 60e3, from: null, phone: null, taken: false });
  return token;
}
const live = (token) => {
  const t = pending.get(token);
  if (t && t.until < Date.now()) pending.delete(token);
  return pending.get(token) || null;
};
// Сообщение от Telegram: /start <токен> или контакт. Номер принимаем только если человек поделился СВОИМ (contact.user_id == его id).
async function tgUpdate(update) {
  const m = update?.message;
  const chat = m?.chat?.id;
  const from = m?.from?.id;
  if (!chat || !from) return;
  const say = (text, markup) => tgCall('sendMessage', { chat_id: chat, text, ...(markup && { reply_markup: markup }) });
  if (m.contact) {
    const t = [...pending.entries()].reverse().find(([, x]) => x.from === from && !x.phone && x.until > Date.now())?.[1];
    if (!t) return say('Откройте ссылку со страницы регистрации заново.');
    const phone = m.contact.user_id === from && phoneNorm(m.contact.phone_number);
    if (!phone) return say('Нужно поделиться своим номером кнопкой «Поделиться номером».');
    t.phone = phone;
    t.taken = Boolean(await db.byLogin(loginOf(phone)));
    return say('Номер подтверждён ✓ Вернитесь на сайт HiKi.', { remove_keyboard: true });
  }
  const text = String(m.text || '').trim();
  // Свой номер владелец сайта указывает в TELEGRAM_ADMIN_ID.
  if (text === '/id') return say(`Ваш номер в Telegram: ${from}${String(from) === adminId() ? '\nЖалобы из открытых комнат приходят сюда.' : ''}`);
  const start = /^\/start\s+([\w-]{10,40})$/.exec(text);
  const t = start && live(start[1]);
  if (!t) return say('Ссылка устарела. Начните регистрацию на сайте HiKi заново.');
  if (t.from && t.from !== from) return say('Эта ссылка уже использована. Начните регистрацию на сайте HiKi заново.');
  t.from = from;
  // Токен могла создать не эта же страница: ссылку мог прислать кто-то другой, чтобы получить ваш номер.
  return say('Вы подтверждаете номер для регистрации на сайте HiKi. Если эту ссылку вам прислал кто-то другой — не жмите кнопку.', { keyboard: [[{ text: 'Поделиться номером', request_contact: true }]], resize_keyboard: true, one_time_keyboard: true });
}

// Комнатам имя и фото нужны сразу, без похода в базу.
const cache = new Map(); // id -> { name, avatar_v, nick, tag } или null (аккаунт удалён)
function remember(u) {
  if (cache.size > 5000) cache.clear();
  if (u) cache.set(u.id, { name: u.name, avatar_v: u.avatar_v, nick: u.nick, tag: tagOf(u) });
  return u;
}
const cached = (id) => cache.get(id);
// Смена ника: 'taken' — занят, null — аккаунта нет; иначе обновлённый пользователь (кэш обновляется).
const setNick = async (id, nick) => { const r = await db.setNick(id, nick); return r && r !== 'taken' ? remember(r) : r; };
async function load(id) {
  const u = await db.byId(id);
  if (!u) cache.set(id, null);
  return remember(u);
}

// Неактивные аккаунты: 90 дней без захода — «заморожен» (скрыт от друзей и поиска, ничего не стирается, заход оживляет сразу),
// 180 дней — удаляется вместе с отзывами, друзьями и историями (каскад в базе). Заморозка считается из users.seen, отдельно не хранится.
const FREEZE_DAYS = 90;
const DELETE_DAYS = 180;
const frozen = new Set(); // id замороженных; пересобирается в sweep()
const touched = new Map(); // id -> когда в последний раз писали «заходил»: в базу не чаще раза в сутки
let touchFailed = false;
const isFrozen = (id) => frozen.has(id);
function touch(id) {
  const now = Date.now();
  if (!id || (now - (touched.get(id) || 0) < 864e5 && !frozen.has(id))) return;
  if (touched.size > 20000) touched.clear();
  touched.set(id, now);
  frozen.delete(id);
  db.touch(id).catch((e) => { if (!touchFailed) console.error('не записал заход (нет колонки seen?):', e.message); touchFailed = true; });
}
async function sweep() {
  const now = Date.now();
  try {
    for (const u of await db.stale(now - DELETE_DAYS * 864e5, 50)) { // до 50 за раз: если часы сервера уйдут вперёд, пострадает не вся база
      await db.remove(u.id);
      cache.set(u.id, null);
      avatars.delete(u.id);
      console.log(`удалён неактивный аккаунт ${u.nick || u.id}`);
    }
    const cold = await db.stale(now - FREEZE_DAYS * 864e5, 1000);
    frozen.clear();
    for (const u of cold) frozen.add(u.id);
  } catch (e) { console.error('неактивные аккаунты:', e.message); }
}
const avatarUrl = (id, u) => (u?.avatar_v ? `/avatar/${id}.jpg?v=${u.avatar_v}` : '');

// Подбор пароля: не больше 10 попыток за 10 минут с одного адреса и на один аккаунт.
const tries = new Map();
function tooMany(key, max = 10, by = 1, ms = 10 * 60e3) {
  const now = Date.now();
  let t = tries.get(key);
  if (!t || t.until < now) tries.set(key, (t = { n: 0, until: now + ms }));
  if (tries.size > 10000) { // не clear(): иначе 10 000 мусорных запросов обнуляли бы счётчик подбора пароля
    for (const [k, x] of tries) if (x.until < now) tries.delete(k);
    for (const k of tries.keys()) { if (tries.size <= 8000) break; if (k !== key) tries.delete(k); }
  }
  return (t.n += by) > max;
}
// Суточный запас одного человека: место в базе и трафик бесплатные, но одни на весь сайт. Без by — только спросить, не исчерпан ли.
// shortcut: счёт в памяти, перезапуск сервера его обнуляет; нужна таблица, если кто-то станет этим пользоваться.
const overDay = (key, max, by = 0) => tooMany(`day:${key}`, max, by, 864e5);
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
  req.on('end', async () => {
    if (res.headersSent) return;
    try { await done(Buffer.concat(parts)); } catch (e) { // мусор вместо данных: отвечаем, а не оставляем запрос висеть
      console.error('неверный запрос:', e.message);
      if (!res.headersSent) fail(res, 400, 'Неверный запрос');
    }
  });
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
  const done = (user, extra) => touch(user.id) || json(res, 200, { user: { ...pub(user), ava: avatarUrl(user.id, user) }, ...extra });
  const oops = (e) => {
    console.error('аккаунт:', e.message, e.cause?.code || ''); // подробности ошибки базы — только в лог, наружу не отдаём
    if (!res.headersSent) json(res, 502, { error: 'Сервер аккаунтов не отвечает. Попробуйте через минуту.' });
  };

  if (req.method === 'GET' && p === '/api/me') {
    if (!uid) return json(res, 200, { enabled, user: null });
    load(uid).then((user) => {
      if (!user) setSession(req, res, null);
      else touch(uid);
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
    if (overDay(`prof:${uid}`, 30, 1)) return fail(res, 429, 'Слишком много изменений за сутки. Попробуйте завтра.');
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
  // Вебхук Telegram: подлинность — по секрету в заголовке.
  if (p === '/api/tg/hook') {
    const got = String(req.headers['x-telegram-bot-api-secret-token'] || '');
    const want = HOOK_SECRET();
    if (!botToken() || !same(got, want)) return res.writeHead(403).end();
    return readRaw(req, res, 65536, (raw) => {
      res.writeHead(200).end(); // Telegram ждёт быстрый ответ, разбираем после
      try { tgUpdate(JSON.parse(raw.toString('utf8'))).catch((e) => console.error('бот Telegram:', e.message)); } catch { /* не JSON — игнорируем */ }
    });
  }
  readRaw(req, res, 4096, (raw) => {
    let b;
    try { b = JSON.parse(raw.toString('utf8') || '{}'); } catch { return fail(res, 400, 'Неверный запрос'); }
    const login = idOf(b.login);
    const pass = String(b.password || '');

    const badPass = pass.length < 8 || pass.length > 128;
    // Шаг 1 регистрации: ссылка на бота. Токен из ссылки страница потом обменивает на подтверждённый номер.
    if (p === '/api/tg/start') {
      if (tooMany(`tg:${ipOf(req)}`, 60)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return bot()
        .then((name) => {
          const token = tgStart();
          json(res, 200, { token, link: `https://t.me/${name}?start=${token}`, minutes: TG_MINUTES });
        })
        .catch((e) => {
          console.error('бот Telegram:', e.message);
          fail(res, 503, 'Регистрация через Telegram пока не настроена');
        });
    }
    // Страница спрашивает (токен в теле, а не в адресе — адреса попадают в логи), поделился ли человек номером в боте.
    if (p === '/api/tg/status') {
      if (tooMany(`tgs:${ipOf(req)}`, 400)) return fail(res, 429, 'Слишком много запросов. Подождите 10 минут.');
      const t = live(b.token);
      return json(res, 200, !t ? { state: 'expired' } : t.phone ? { state: 'ok', phone: t.phone, taken: t.taken } : { state: 'wait' });
    }
    // Шаг 2: токен с подтверждённым номером + пароль. Номер уникален, второй аккаунт на него не создать.
    if (p === '/api/register') {
      const t = live(b.tg);
      if (!t?.phone) return fail(res, 400, 'Номер ещё не подтверждён в Telegram');
      if (badPass) return fail(res, 400, 'Пароль — от 8 до 128 символов');
      const nick = nickOf(b.nick);
      if (nickError(nick)) return fail(res, 400, NICK.test(nick) ? nickError(nick) : 'Придумайте ник: 3–20 знаков, латинские буквы, цифры и _');
      if (tooMany(`reg:${ipOf(req)}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      if (t.busy) return fail(res, 429, 'Регистрация уже идёт');
      t.busy = true; // токен одноразовый: удаляем после записи, а если база не ответила или ник занят — оставляем, чтобы не гонять человека в Telegram заново
      const code = newCode();
      return db.byNick(nick)
        .then((taken) => taken || Promise.all([hashPass(pass), hashCode(code)])
          .then(([hash, recovery]) => db.create({ login: loginOf(t.phone), pass: hash, recovery, nick, name: cleanName(b.name) || 'Гость' })))
        .then((user) => {
          if (user === null) { // база отказала: занят номер или (редкая гонка) только что заняли ник
            return db.byNick(nick).then((x) => {
              if (x) { t.busy = false; return fail(res, 409, NICK_TAKEN); }
              pending.delete(b.tg);
              fail(res, 409, TAKEN);
            }, (e) => { t.busy = false; oops(e); });
          }
          if (typeof user === 'string') { t.busy = false; return fail(res, 409, NICK_TAKEN); } // byNick вернул id: ник занят
          pending.delete(b.tg);
          setSession(req, res, user);
          done(remember(user), user.recovery ? { code } : {}); // код показываем один раз (и только если он сохранился)
        }, (e) => { t.busy = false; oops(e); });
    }
    // Забыл пароль: логин + код восстановления → новый пароль. Код одноразовый: взамен выдаём новый.
    if (p === '/api/reset') {
      if (badPass) return fail(res, 400, 'Новый пароль — от 8 до 128 символов');
      if (tooMany(`ip:${ipOf(req)}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return findForLogin(b.login)
        .then(async (user) => {
          if (tooMany(`login:${user?.id || login}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
          const good = await checkCode(b.code, user?.recovery || await DUMMY);
          if (!user?.recovery || !good) return fail(res, 401, 'Неверный ник или код восстановления');
          const code = newCode();
          const [hash, recovery] = await Promise.all([hashPass(pass), hashCode(code)]);
          const saved = await db.update(user.id, { pass: hash, recovery });
          if (!saved) return fail(res, 401, 'Аккаунт не найден');
          setSession(req, res, saved);
          done(remember(saved), saved.recovery ? { code } : {});
        })
        .catch(oops);
    }
    if (p === '/api/login') {
      if (tooMany(`ip:${ipOf(req)}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return findForLogin(b.login)
        .then(async (user) => {
          if (tooMany(`login:${user?.id || login}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.'); // на аккаунт, а не на то, как его написали: «anna», «@anna» и номер — один счёт
          const good = await checkPass(pass, user?.pass || await DUMMY);
          if (!user || !good) return fail(res, 401, 'Неверный ник или пароль');
          setSession(req, res, user);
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
      if (overDay(`prof:${uid}`, 30, 1)) return fail(res, 429, 'Слишком много изменений за сутки. Попробуйте завтра.');
      return db.update(uid, { name }).then((user) => (user ? done(remember(user)) : fail(res, 401, 'Аккаунт не найден')), oops);
    }
    // Удаление — только с паролем, как новый код: украденная cookie не должна стирать аккаунт.
    if (p === '/api/account' && req.method === 'DELETE') {
      if (tooMany(`code:${uid}`)) return fail(res, 429, 'Слишком много попыток. Подождите 10 минут.');
      return db.byId(uid)
        .then(async (cur) => {
          if (!cur) return fail(res, 401, 'Аккаунт не найден');
          const full = await db.byLogin(cur.login);
          if (!full || !(await checkPass(pass, full.pass))) return fail(res, 401, 'Неверный пароль');
          await db.remove(uid);
          cache.set(uid, null);
          avatars.delete(uid);
          setSession(req, res, null);
          res.writeHead(204).end();
        })
        .catch(oops);
    }
    fail(res, 404, 'Нет такого действия');
  });
}

// Бесплатная база Supabase засыпает после недели без запросов — раз в день её трогаем.
const ping = () => remote && rest('GET', '?select=id&limit=1').catch((e) => console.error('база не ответила:', e.message));

// Смотреть только с аккаунтом — когда аккаунты в настоящей базе. В памяти (локально, тесты) они пропадают при перезапуске, там не требуем.
// Для отзывов (reviews.js): та же база, лимиты и разбор запросов.
const table = remote ? (name, method, query, body, prefer) => call(method, query, body, name, prefer) : null;
module.exports = { mac, startBot, report, route, sweep, touch, isFrozen, uidFrom, cached, load, setNick, byNick: (n) => db.byNick(n), NICK, nickOf, nickError, BAD_NICK, NICK_TAKEN, avatarUrl, enabled, ping, ipOf, tooMany, overDay, readRaw, json, fail, table, required: remote };
