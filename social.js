// Друзья (заявка → подтверждение, поиск по нику) и истории (фото + текст на 24 часа, видят только друзья).
// В Supabase — колонка users.nick, таблицы friends, stories, messages (личные чаты) и представление chats (последнее сообщение и непрочитанные); без базы — в памяти (локальный запуск и тесты).
// Телефон и логин сюда не попадают никогда: про других людей отдаём только имя, ник и фото.
const crypto = require('node:crypto');
const accounts = require('./accounts');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DAY = 864e5;
const MAX_STORIES = 5; // активных у одного человека
const MAX_FRIENDS = 300; // друзей и заявок вместе
const PHOTO_MAX = 200 * 1024;
const clean = (s, max) => String(s ?? '').replace(/\p{C}/gu, '').trim().slice(0, max);
const since = () => new Date(Date.now() - DAY).toISOString();
const esc = encodeURIComponent;

const T = accounts.table;
const memEdges = []; // { a, b, status }: a отправил заявку b
const memStories = []; // { id, user_id, photo, text, at }
// id и ник попадают в запросы только после проверки UUID / NICK.
const db = T ? {
  people: async (ids) => (ids.length ? new Map((await T('users', 'GET', `?id=in.(${ids.join(',')})&select=id,name,avatar_v,nick`)).map((u) => [u.id, u])) : new Map()),
  edges: (uid) => T('friends', 'GET', `?or=(a.eq.${uid},b.eq.${uid})&select=a,b,status&limit=1000`),
  addEdge: (a, b) => T('friends', 'POST', '?on_conflict=a,b', { a, b, status: 'pending' }, 'resolution=ignore-duplicates,return=representation'),
  accept: async (a, b) => (await T('friends', 'PATCH', `?a=eq.${a}&b=eq.${b}&status=eq.pending&select=a`, { status: 'ok' })).length > 0,
  delEdge: async (a, b, pendingOnly) => (await T('friends', 'DELETE', `?a=eq.${a}&b=eq.${b}${pendingOnly ? '&status=eq.pending' : ''}&select=a`)).length > 0,
  addStory: async (row) => (await T('stories', 'POST', '?select=id,at', row))[0],
  stories: (ids) => T('stories', 'GET', `?user_id=in.(${ids.join(',')})&at=gt.${esc(since())}&select=id,user_id,text,at&order=at.asc&limit=500`),
  story: async (id) => (await T('stories', 'GET', `?id=eq.${id}&select=user_id,photo,at`))[0] || null,
  delStory: async (uid, id) => (await T('stories', 'DELETE', `?id=eq.${id}&user_id=eq.${uid}&select=id`)).length > 0,
  purge: (uid) => T('stories', 'DELETE', `?user_id=eq.${uid}&at=lt.${esc(since())}&select=id`),
  purgeOld: () => T('stories', 'DELETE', `?at=lt.${esc(since())}&select=id`),
  chats: (uid) => T('chats', 'GET', `?or=(a.eq.${uid},b.eq.${uid})`),
  history: ([a, b]) => T('messages', 'GET', `?a=eq.${a}&b=eq.${b}&select=n,author,at,text,type,dur,reply,reacts,edited,deleted,seen&order=n.desc&limit=200`),
  // Одна и та же запись для нового сообщения, правки, реакции и удаления: строку перезаписываем целиком, повтор после обрыва ничего не портит.
  saveMsg: (row) => T('messages', 'POST', '?on_conflict=a,b,n&select=n', row, 'resolution=merge-duplicates,return=representation'),
  markSeen: ([a, b], author, n) => T('messages', 'PATCH', `?a=eq.${a}&b=eq.${b}&author=eq.${author}&n=lte.${n}&seen=is.false&select=n`, { seen: true }),
  voice: async ([a, b], n) => (await T('messages', 'GET', `?a=eq.${a}&b=eq.${b}&n=eq.${n}&select=voice`))[0]?.voice,
} : {
  people: async (ids) => new Map((await Promise.all(ids.map(async (id) => {
    const u = accounts.cached(id) ?? await accounts.load(id).catch(() => null);
    return [id, u && { id, name: u.name, avatar_v: u.avatar_v, nick: u.nick || null }];
  }))).filter(([, u]) => u)),
  edges: async (uid) => memEdges.filter((e) => e.a === uid || e.b === uid).map((e) => ({ ...e })),
  addEdge: async (a, b) => { if (!memEdges.some((e) => e.a === a && e.b === b)) memEdges.push({ a, b, status: 'pending' }); },
  accept: async (a, b) => {
    const e = memEdges.find((x) => x.a === a && x.b === b && x.status === 'pending');
    if (e) e.status = 'ok';
    return Boolean(e);
  },
  delEdge: async (a, b, pendingOnly) => {
    const i = memEdges.findIndex((e) => e.a === a && e.b === b && (!pendingOnly || e.status === 'pending'));
    if (i >= 0) memEdges.splice(i, 1);
    return i >= 0;
  },
  addStory: async (row) => {
    const s = { id: crypto.randomUUID(), at: new Date().toISOString(), ...row };
    memStories.push(s);
    if (memStories.length > 300) memStories.shift(); // без базы память не безразмерная
    return { id: s.id, at: s.at };
  },
  stories: async (ids) => memStories.filter((s) => ids.includes(s.user_id) && s.at > since()).map(({ photo, ...s }) => s),
  story: async (id) => memStories.find((s) => s.id === id) || null,
  delStory: async (uid, id) => {
    const i = memStories.findIndex((s) => s.id === id && s.user_id === uid);
    if (i >= 0) memStories.splice(i, 1);
    return i >= 0;
  },
  purgeOld: async () => { for (let i = memStories.length - 1; i >= 0; i--) if (memStories[i].at <= since()) memStories.splice(i, 1); },
  purge: async (uid) => { for (let i = memStories.length - 1; i >= 0; i--) if (memStories[i].user_id === uid && memStories[i].at <= since()) memStories.splice(i, 1); },
  // без базы переписка живёт, пока жива комната
  chats: async () => [],
  history: async () => [],
  saveMsg: async () => {},
  markSeen: async () => {},
  voice: async () => null,
};

// Замороженных (3 месяца без захода) не видно: ни в поиске, ни в друзьях, ни в историях; когда человек вернётся, всё на месте.
const peopleRaw = db.people;
db.people = (ids) => peopleRaw(ids.filter((id) => !accounts.isFrozen(id)));

// Личный чат двоих друзей — закрытая комната на движке комнат. Имя нельзя угадать: HMAC от пары секретом сервера.
const dmRoom = (a, b) => 'dm-' + crypto.createHash('sha256').update(accounts.mac(`dm:${[a, b].sort().join(':')}`)).digest('hex').slice(0, 28);
let liveRooms = new Map(); // комнаты сервера: из них берём последнее сообщение и счётчик непрочитанных
const link = (rooms) => { liveRooms = rooms; };
const dmOf = (uid, fid) => {
  const r = liveRooms.get(dmRoom(uid, fid));
  if (!r?.dm) return undefined;
  const all = [...r.msgs.values()];
  const m = all.at(-1);
  return { unread: all.filter((x) => x.uid !== uid && !x.seen && !x.deleted).length, ...(m && { last: m.deleted ? '' : m.media ? '🎤 Голосовое' : m.text.slice(0, 80), mine: m.uid === uid, at: m.at }) };
};
// Личная переписка в базе: пара хранится по возрастанию id, поэтому у обоих друзей она одна.
const pair = (dm) => [...dm].sort();
async function history(uid, peer) {
  const ids = pair([uid, peer]);
  const [rows, people] = await Promise.all([db.history(ids), db.people(ids)]);
  return rows.reverse().map((x) => ({ ...x, user: people.get(x.author) }));
}
const saveMsg = (dm, row) => { const [a, b] = pair(dm); return db.saveMsg({ a, b, ...row }); };
const markSeen = (dm, author, n) => db.markSeen(pair(dm), author, n);
const voice = (dm, n) => db.voice(pair(dm), n);

const other = (e, uid) => (e.a === uid ? e.b : e.a);
const state = (uid, e) => (!e ? 'none' : e.status === 'ok' ? 'friends' : e.a === uid ? 'sent' : 'received');
const card = (u, extra) => ({ id: u.id, name: u.name, nick: u.nick || null, ava: accounts.avatarUrl(u.id, u), ...extra });

async function areFriends(a, b) {
  if (accounts.isFrozen(b)) return false;
  return (await db.edges(a)).some((e) => e.status === 'ok' && other(e, a) === b);
}

async function overview(uid) {
  const edges = await db.edges(uid);
  const ids = [...new Set([uid, ...edges.map((e) => other(e, uid))])];
  const withStory = ids.filter((id) => id === uid || edges.some((e) => e.status === 'ok' && other(e, uid) === id));
  const [people, stories, chats] = await Promise.all([db.people(ids), db.stories(withStory), db.chats(uid)]);
  const saved = new Map(chats.map((c) => [other(c, uid), {
    unread: c.a === uid ? c.unread_a : c.unread_b, last: c.deleted ? '' : c.type ? '🎤 Голосовое' : c.text, mine: c.author === uid, at: Date.parse(c.at),
  }]));
  const hasStory = new Set(stories.map((s) => s.user_id));
  const list = (pick) => edges.filter(pick).map((e) => people.get(other(e, uid))).filter(Boolean).map((u) => card(u, { story: hasStory.has(u.id) }));
  const friends = list((e) => e.status === 'ok').map((f) => ({ ...f, dm: dmOf(uid, f.id) || saved.get(f.id) }));
  return {
    unread: friends.reduce((n, f) => n + (f.dm?.unread || 0), 0),
    me: { nick: people.get(uid)?.nick || null, story: hasStory.has(uid) },
    friends,
    incoming: list((e) => e.status === 'pending' && e.b === uid),
    outgoing: list((e) => e.status === 'pending' && e.a === uid),
  };
}

// Истории: мои и друзей за последние 24 часа, без самих фото (их отдаёт /story/<id>.jpg только друзьям).
// Истории старше суток удаляются у всех раз в час (раньше — только когда сам автор публиковал новую).
let swept = 0;
function sweep() {
  if (Date.now() - swept < 36e5) return;
  swept = Date.now();
  db.purgeOld().catch((e) => console.error('друзья: очистка историй:', e.message));
}
async function feed(uid) {
  sweep();
  const edges = await db.edges(uid);
  const ids = [uid, ...edges.filter((e) => e.status === 'ok').map((e) => other(e, uid))];
  const [people, rows] = await Promise.all([db.people(ids), db.stories(ids)]);
  const out = [];
  for (const id of ids) {
    const items = rows.filter((s) => s.user_id === id).sort((x, y) => x.at.localeCompare(y.at)).map(({ id: sid, text, at }) => ({ id: sid, text, at }));
    if (items.length && people.get(id)) out.push({ user: card(people.get(id), { me: id === uid }), items });
  }
  return out.sort((x, y) => Number(y.user.me) - Number(x.user.me) || y.items.at(-1).at.localeCompare(x.items.at(-1).at)); // мои первыми, потом по свежести
}

function route(req, res, u) {
  const { json, fail } = accounts;
  const uid = accounts.uidFrom(req);
  const p = u.pathname;
  const oops = (e) => {
    console.error('друзья:', e.message);
    if (res.headersSent) return;
    // колонки nick или таблиц friends/stories/messages ещё нет в базе (или API Supabase не обновил схему) — пишем, чего именно
    const miss = /messages|chats/.test(e.message) ? 'таблицы messages или представления chats' : /friends/.test(e.message) ? 'таблицы friends' : /stories/.test(e.message) ? 'таблицы stories' : /nick/.test(e.message) ? 'колонки nick' : '';
    const code = /"code":"([A-Z0-9]+)"/.exec(e.message)?.[1]; // PGRST205 — кэш схемы, 42501 — RLS и несекретный ключ
    if (miss) return fail(res, 503, `Друзья и истории пока не включены: в базе нет ${miss}. Выполните SQL из README.${code ? ` (код ${code})` : ''}`);
    fail(res, 502, 'Сервер не отвечает. Попробуйте через минуту.');
  };
  if (!uid) return fail(res, 401, 'Войдите в аккаунт');
  // каждый кадр истории — отдельный запрос, поэтому запас большой
  if (accounts.tooMany(`soc:${uid}`, 600)) return fail(res, 429, 'Слишком часто. Подождите 10 минут.');
  const body = (max, fn) => {
    if (!(req.headers['content-type'] || '').startsWith('application/json')) return fail(res, 415, 'Нужен JSON');
    accounts.readRaw(req, res, max, (raw) => {
      let b;
      try { b = JSON.parse(raw.toString('utf8')) || {}; } catch { return fail(res, 400, 'Неверный запрос'); }
      Promise.resolve(fn(b)).catch(oops);
    });
  };
  const edgeBetween = async (a, b) => (await db.edges(a)).find((e) => (e.a === a && e.b === b) || (e.a === b && e.b === a));

  const photo = req.method === 'GET' && /^\/story\/([0-9a-f-]{36})\.jpg$/.exec(p);
  if (photo) {
    if (!UUID.test(photo[1])) return res.writeHead(404).end();
    return db.story(photo[1]).then(async (s) => {
      // чужую историю отдаём только другу; всем остальным она «не существует»
      const ok = s && s.at > since() && !accounts.isFrozen(s.user_id) && (s.user_id === uid || (await edgeBetween(uid, s.user_id))?.status === 'ok');
      if (!ok) return res.writeHead(404).end();
      res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'private, max-age=3600', 'x-content-type-options': 'nosniff' }).end(Buffer.from(s.photo, 'base64'));
    }).catch(oops);
  }

  if (req.method === 'GET' && p === '/api/dm') { // имя личной комнаты с другом
    const to = u.searchParams.get('with') || '';
    if (!UUID.test(to) || to === uid) return fail(res, 400, 'Неверный запрос');
    return areFriends(uid, to).then((ok) => (ok ? json(res, 200, { room: dmRoom(uid, to) }) : fail(res, 403, 'Писать можно только друзьям')), oops);
  }
  if (req.method === 'GET' && p === '/api/friends') return overview(uid).then((d) => json(res, 200, d), oops);
  if (req.method === 'GET' && p === '/api/stories') return feed(uid).then((d) => json(res, 200, d), oops);

  if (req.method === 'GET' && p === '/api/find') {
    if (accounts.tooMany(`find:${uid}`, 30)) return fail(res, 429, 'Слишком много поисков. Подождите 10 минут.');
    const nick = accounts.nickOf(u.searchParams.get('nick'));
    if (!accounts.NICK.test(nick)) return fail(res, 400, accounts.BAD_NICK);
    return accounts.byNick(nick).then(async (id) => {
      if (!id) return fail(res, 404, 'Никого с таким ником нет');
      if (id === uid) return fail(res, 400, 'Это вы');
      const [people, e] = await Promise.all([db.people([id]), edgeBetween(uid, id)]);
      if (!people.get(id)) return fail(res, 404, 'Никого с таким ником нет');
      json(res, 200, card(people.get(id), { state: state(uid, e) }));
    }).catch(oops);
  }

  if (req.method === 'POST' && p === '/api/nick') {
    return body(1024, async (b) => {
      const nick = accounts.nickOf(b.nick);
      if (accounts.nickError(nick)) return fail(res, 400, accounts.nickError(nick));
      const r = await accounts.setNick(uid, nick);
      if (r === 'taken') return fail(res, 409, accounts.NICK_TAKEN);
      if (!r) return fail(res, 401, 'Аккаунт не найден');
      json(res, 200, { nick });
    });
  }

  if (req.method === 'POST' && p === '/api/friend') {
    return body(1024, async (b) => {
      const to = String(b.to || '');
      if (!UUID.test(to) || to === uid) return fail(res, 400, 'Неверный запрос');
      if (accounts.tooMany(`fr:${uid}`, 30)) return fail(res, 429, 'Слишком много заявок. Подождите 10 минут.');
      const [people, edges] = await Promise.all([db.people([to]), db.edges(uid)]);
      if (!people.get(to)) return fail(res, 404, 'Человек не найден');
      const e = edges.find((x) => x.a === to || x.b === to);
      if (e?.status === 'ok') return fail(res, 409, 'Вы уже друзья');
      if (e?.a === uid) return fail(res, 409, 'Заявка уже отправлена');
      if (e) { await db.accept(to, uid); return json(res, 200, { state: 'friends' }); } // он уже звал нас — это согласие
      if (edges.length >= MAX_FRIENDS) return fail(res, 400, 'Слишком много друзей и заявок');
      await db.addEdge(uid, to);
      json(res, 200, { state: 'sent' });
    });
  }
  if (req.method === 'POST' && (p === '/api/friend/accept' || p === '/api/friend/decline')) {
    return body(1024, async (b) => {
      const from = String(b.from || '');
      if (!UUID.test(from)) return fail(res, 400, 'Неверный запрос');
      const ok = p.endsWith('accept') ? await db.accept(from, uid) : await db.delEdge(from, uid, true);
      ok ? json(res, 200, { ok: true }) : fail(res, 404, 'Заявки нет');
    });
  }
  if (req.method === 'DELETE' && p === '/api/friend') { // удалить друга или отменить свою заявку
    return body(1024, async (b) => {
      const id = String(b.id || '');
      if (!UUID.test(id)) return fail(res, 400, 'Неверный запрос');
      const ok = (await Promise.all([db.delEdge(uid, id), db.delEdge(id, uid)])).some(Boolean); // обе строки: они есть, если заявки отправили одновременно
      for (const c of liveRooms.get(dmRoom(uid, id))?.clients || []) c.end(); // открытый чат закрываем сразу, а не когда бывший друг сам выйдет
      ok ? res.writeHead(204).end() : fail(res, 404, 'Не найдено');
    });
  }

  if (req.method === 'POST' && p === '/api/story') {
    return body(Math.ceil(PHOTO_MAX * 1.4) + 2048, async (b) => {
      if (accounts.tooMany(`story:${uid}`, 20)) return fail(res, 429, 'Слишком часто. Подождите 10 минут.');
      const bytes = typeof b.photo === 'string' ? Buffer.from(b.photo, 'base64') : Buffer.alloc(0);
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return fail(res, 400, 'Это не фото JPEG');
      if (bytes.length > PHOTO_MAX) return fail(res, 413, 'Фото слишком большое');
      await db.purge(uid);
      if ((await db.stories([uid])).length >= MAX_STORIES) return fail(res, 400, `Не больше ${MAX_STORIES} историй за сутки. Удалите одну из старых.`);
      const s = await db.addStory({ user_id: uid, photo: bytes.toString('base64'), text: clean(b.text, 120) });
      json(res, 200, { id: s.id, at: s.at });
    });
  }
  if (req.method === 'DELETE' && p === '/api/story') {
    return body(1024, async (b) => {
      const id = String(b.id || '');
      if (!UUID.test(id)) return fail(res, 400, 'Неверный запрос');
      (await db.delStory(uid, id)) ? res.writeHead(204).end() : fail(res, 404, 'История не найдена');
    });
  }
  res.writeHead(404).end();
}

module.exports = { route, dmRoom, areFriends, link, history, saveMsg, markSeen, voice, stored: Boolean(T) };
