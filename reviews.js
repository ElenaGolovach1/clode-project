// Оценки (1–5) и отзывы о фильмах archive.org. В Supabase — таблица reviews (одна запись на человека и фильм),
// без базы — в памяти (локальный запуск и тесты).
const crypto = require('node:crypto');
const accounts = require('./accounts');

const FILM = /^\w[\w.-]{0,99}$/; // идентификатор archive.org, как в server.js
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Без управляющих символов и «переворачивающих» текст; переносы строк в отзыве оставляем.
const clean = (s, max) => String(s ?? '').replace(/[\0-\x09\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g, '')
  .replace(/\n{3,}/g, '\n\n').trim().slice(0, max);

// Название берём у archive.org, а не из браузера: подписать чужой фильм как угодно нельзя.
const titles = new Map(); // id → Promise<название | null>
function titleOf(id) {
  if (!titles.has(id)) {
    const job = fetch(`https://archive.org/metadata/${encodeURIComponent(id)}/metadata/title`, { signal: AbortSignal.timeout(10000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`archive.org ${r.status}`))))
      .then((d) => clean([].concat(d.result ?? [])[0], 120).replace(/\n/g, ' ') || null);
    job.catch(() => titles.delete(id)); // сбой сети не запоминаем
    titles.set(id, job);
    if (titles.size > 1000) titles.delete(titles.keys().next().value);
  }
  return titles.get(id);
}

const T = accounts.table;
const mem = []; // { user_id, film, title, stars, text, at }
const memReplies = []; // { id, film, review_user, user_id, text, at }
const newest = (a, b) => b.at.localeCompare(a.at);
// film и user_id попадают в запрос только после проверки FILM / подписи cookie.
const db = T ? {
  forFilm: (film) => T('reviews', 'GET', `?film=eq.${film}&select=user_id,title,stars,text,at,users(name,avatar_v)&order=at.desc&limit=500`),
  recent: () => T('reviews', 'GET', '?select=film,title,stars,at&order=at.desc&limit=500'),
  save: (row) => T('reviews', 'POST', '?on_conflict=user_id,film', row, 'resolution=merge-duplicates,return=representation'),
  // ответы удаляются вместе с отзывом (внешний ключ on delete cascade)
  drop: async (uid, film) => (await T('reviews', 'DELETE', `?user_id=eq.${uid}&film=eq.${film}`)).length > 0,
  text: async (uid, film) => (await T('reviews', 'GET', `?user_id=eq.${uid}&film=eq.${film}&select=text`))[0]?.text || '',
  repliesFor: (film) => T('replies', 'GET', `?film=eq.${film}&select=id,review_user,user_id,text,at,users(name,avatar_v)&order=at.asc&limit=1000`),
  reply: (row) => T('replies', 'POST', '', row),
  // удалить ответ может его автор и автор отзыва, под которым он написан
  dropReply: async (id, uid) => (await T('replies', 'DELETE', `?id=eq.${id}&or=(user_id.eq.${uid},review_user.eq.${uid})`)).length > 0,
} : {
  forFilm: async (film) => mem.filter((r) => r.film === film).sort(newest).slice(0, 500),
  recent: async () => [...mem].sort(newest).slice(0, 500),
  save: async (row) => {
    const old = mem.find((r) => r.user_id === row.user_id && r.film === row.film);
    old ? Object.assign(old, row) : mem.push({ text: '', ...row });
  },
  drop: async (uid, film) => {
    const i = mem.findIndex((r) => r.user_id === uid && r.film === film);
    if (i < 0) return false;
    mem.splice(i, 1);
    for (let j = memReplies.length - 1; j >= 0; j--) if (memReplies[j].review_user === uid && memReplies[j].film === film) memReplies.splice(j, 1);
    return true;
  },
  text: async (uid, film) => mem.find((r) => r.user_id === uid && r.film === film)?.text || '',
  repliesFor: async (film) => memReplies.filter((r) => r.film === film),
  reply: async (row) => { memReplies.push({ id: crypto.randomUUID(), at: new Date().toISOString(), ...row }); },
  dropReply: async (id, uid) => {
    const i = memReplies.findIndex((r) => r.id === id && (r.user_id === uid || r.review_user === uid));
    if (i < 0) return false;
    memReplies.splice(i, 1);
    return true;
  },
};
const person = async (id, embedded) => {
  const user = embedded || (accounts.cached(id) ?? await accounts.load(id).catch(() => null));
  return { name: user?.name || 'Аккаунт удалён', ava: accounts.avatarUrl(id, user) };
};

// Средняя оценка, сколько оценок, моя оценка и (full) последние отзывы с текстом.
// shortcut: среднее — по последним 500 оценкам фильма; нужен подсчёт в базе (view), если оценок станет больше.
async function summary(film, uid, full) {
  // ответы не должны ломать страницу фильма, пока таблицы replies нет в базе
  const [title, rows, replies] = await Promise.all([titleOf(film).catch(() => null), db.forFilm(film), full ? db.repliesFor(film).catch((e) => { console.error('ответы:', e.message); return []; }) : []]);
  if (!title && !rows.length) return null;
  const n = rows.length;
  const avg = n ? Math.round((rows.reduce((s, r) => s + r.stars, 0) / n) * 10) / 10 : 0;
  const mine = uid && rows.find((r) => r.user_id === uid);
  const out = { id: film, title: title || rows[0].title, avg, n, mine: mine ? { stars: mine.stars, text: mine.text } : null };
  if (full) {
    // by — автор отзыва: на него отвечают. shortcut: ответов читаем до 1000 на фильм, в окно попадают самые старые.
    out.list = await Promise.all(rows.filter((r) => r.text).slice(0, 50).map(async (r) => ({
      ...(await person(r.user_id, r.users)), by: r.user_id, stars: r.stars, text: r.text, at: r.at, mine: r.user_id === uid,
      replies: await Promise.all(replies.filter((x) => x.review_user === r.user_id).slice(0, 100).map(async (x) => ({
        ...(await person(x.user_id, x.users)), id: x.id, text: x.text, at: x.at, mine: x.user_id === uid, canDelete: x.user_id === uid || r.user_id === uid,
      }))),
    })));
  }
  return out;
}

// Что обсуждают: фильмы с последними отзывами, без повторов.
// shortcut: считаем по последним 500 отзывам на всём сайте; нужен запрос с группировкой в базе, если отзывов станет больше.
async function recentFilms() {
  const by = new Map();
  for (const r of await db.recent()) {
    if (!by.has(r.film) && by.size < 20) by.set(r.film, { id: r.film, title: r.title, sum: 0, n: 0 });
    const f = by.get(r.film);
    if (f) { f.sum += r.stars; f.n++; }
  }
  return [...by.values()].map(({ sum, ...f }) => ({ ...f, avg: Math.round((sum / f.n) * 10) / 10 }));
}

function route(req, res, u) {
  const { json, fail } = accounts;
  const uid = accounts.uidFrom(req);
  if (accounts.required && !uid) return fail(res, 401, 'Войдите в аккаунт');
  const oops = (e) => {
    console.error('отзывы:', e.message);
    if (res.headersSent) return;
    // таблицы reviews ещё нет в базе — пишем понятно, а не «сервер не отвечает»
    if (/reviews|replies/.test(e.message)) return fail(res, 503, 'Отзывы пока не включены');
    fail(res, 502, 'Сервер не отвечает. Попробуйте через минуту.');
  };

  if (req.method === 'GET' && u.pathname === '/api/films') return recentFilms().then((list) => json(res, 200, list), oops);
  if (req.method === 'GET' && u.pathname === '/api/film') {
    const film = u.searchParams.get('id') || '';
    if (!FILM.test(film)) return fail(res, 400, 'Неверный фильм');
    return summary(film, uid, u.searchParams.has('full')).then((d) => (d ? json(res, 200, d) : fail(res, 404, 'Фильм не найден')), oops);
  }
  if (req.method === 'DELETE' && u.pathname === '/api/review') {
    if (!uid) return fail(res, 401, 'Войдите в аккаунт');
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return fail(res, 415, 'Нужен JSON');
    return accounts.readRaw(req, res, 4096, async (raw) => {
      let b;
      try { b = JSON.parse(raw.toString('utf8')) || {}; } catch { return fail(res, 400, 'Неверный запрос'); }
      const film = String(b.film || '');
      if (!FILM.test(film)) return fail(res, 400, 'Неверный фильм');
      if (accounts.tooMany(`rev:${uid}`, 30)) return fail(res, 429, 'Слишком часто. Подождите 10 минут.');
      try {
        if (!(await db.drop(uid, film))) return fail(res, 404, 'Отзыв не найден');
        json(res, 200, await summary(film, uid, true));
      } catch (e) { oops(e); }
    });
  }
  if (req.method === 'POST' && u.pathname === '/api/review') {
    if (!uid) return fail(res, 401, 'Войдите в аккаунт');
    // как и у аккаунтов: чужой сайт не пришлёт JSON без разрешения браузера (CORS)
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return fail(res, 415, 'Нужен JSON');
    return accounts.readRaw(req, res, 4096, async (raw) => {
      let b;
      try { b = JSON.parse(raw.toString('utf8')) || {}; } catch { return fail(res, 400, 'Неверный запрос'); }
      const film = String(b?.film || '');
      if (!FILM.test(film) || !Number.isInteger(b.stars) || b.stars < 1 || b.stars > 5) return fail(res, 400, 'Оценка — от 1 до 5');
      if (b.text !== undefined && typeof b.text !== 'string') return fail(res, 400, 'Неверный отзыв');
      if (accounts.tooMany(`rev:${uid}`, 30)) return fail(res, 429, 'Слишком часто. Подождите 10 минут.');
      try {
        const title = await titleOf(film);
        if (!title) return fail(res, 404, 'Фильм не найден');
        // без text — меняется только оценка, написанный раньше отзыв остаётся
        await db.save({ user_id: uid, film, title, stars: b.stars, at: new Date().toISOString(), ...(b.text !== undefined && { text: clean(b.text, 1000) }) });
        json(res, 200, await summary(film, uid, true));
      } catch (e) { oops(e); }
    });
  }
  if (u.pathname === '/api/reply' && (req.method === 'POST' || req.method === 'DELETE')) {
    if (!uid) return fail(res, 401, 'Войдите в аккаунт');
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return fail(res, 415, 'Нужен JSON');
    return accounts.readRaw(req, res, 4096, async (raw) => {
      let b;
      try { b = JSON.parse(raw.toString('utf8')) || {}; } catch { return fail(res, 400, 'Неверный запрос'); }
      if (accounts.tooMany(`rep:${uid}`, 60)) return fail(res, 429, 'Слишком часто. Подождите 10 минут.');
      try {
        if (req.method === 'DELETE') {
          if (!UUID.test(String(b.id))) return fail(res, 400, 'Неверный ответ');
          return (await db.dropReply(b.id, uid)) ? res.writeHead(204).end() : fail(res, 404, 'Ответ не найден');
        }
        const film = String(b.film || ''), to = String(b.to || '');
        const text = typeof b.text === 'string' ? clean(b.text, 500) : '';
        if (!FILM.test(film) || !UUID.test(to)) return fail(res, 400, 'Неверный запрос');
        if (!text) return fail(res, 400, 'Напишите ответ');
        if (!(await db.text(to, film))) return fail(res, 404, 'Отзыв не найден'); // отвечать можно только на отзыв с текстом
        await db.reply({ film, review_user: to, user_id: uid, text });
        json(res, 200, await summary(film, uid, true));
      } catch (e) { oops(e); }
    });
  }
  res.writeHead(404).end();
}

module.exports = { route };
