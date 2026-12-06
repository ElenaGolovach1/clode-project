# HiKi

Друзья смотрят одно видео на разных телефонах (iPhone и Android). Когда кто-то ставит на паузу, запускает или перематывает, у всех остальных происходит то же самое.

## Как пользоваться

1. Откройте адрес приложения в браузере (телефон или компьютер) и зарегистрируйтесь: номер телефона подтверждается в Telegram-боте, на один номер один аккаунт. После входа появятся поиск и вкладки.
2. На вкладке «Комнаты» нажмите «Создать и пригласить», затем «Пригласить друзей» и отправьте ссылку. По ссылке может войти сколько угодно человек (им тоже нужен аккаунт).
   Или откройте открытую комнату с названием: она появится в списке, и зайти может любой.
3. Один из вас вставляет прямую ссылку на видео (`.mp4`) и нажимает «Открыть»: видео откроется у всех.
   Или каждый выбирает у себя один и тот же файл с телефона.
4. Нажмите ▶. На iPhone при первом запуске остальным может понадобиться самим нажать ▶ один раз.

Установка на телефон, с иконкой на экране: кнопка «Установить на телефон» на главной.
- Android (Chrome, Samsung Internet): кнопка открывает системное окно установки.
- iPhone: Safari → «Поделиться» → «На экран „Домой“» (кнопка покажет эту подсказку).
Без интернета установленное приложение открывается, но смотреть и общаться можно только в сети.

## Запуск

Нужен только Node.js 20+, других зависимостей нет.

```bash
npm start
```

Сервер слушает порт `3000` (или порт из переменной окружения `PORT`).

- **Дома по Wi-Fi:** запустите на компьютере, а на телефонах откройте `http://<IP компьютера>:3000`.
- **Через интернет:** разместите репозиторий на любом хостинге Node.js (Render, Railway, Fly.io и т.п.). Команда запуска: `npm start`.

## Аккаунты и переменные окружения

Без настроек сайт запускается и работает: аккаунты хранятся в памяти и пропадают при перезапуске, смотреть можно без входа. На Render без Supabase регистрация выключена, а в логе при старте будет предупреждение.

| Переменная | Зачем |
| --- | --- |
| `SUPABASE_URL`, `SUPABASE_KEY` | База аккаунтов и отзывов (секретный ключ `sb_secret_…`, только на сервере). Если заданы, смотреть можно только с аккаунтом. |
| `TELEGRAM_BOT_TOKEN` | Токен бота из @BotFather: он подтверждает номер телефона при регистрации. Без него регистрация отвечает 503. |
| `PUBLIC_URL` | Адрес сайта по https для вебхука бота. На Render берётся из `RENDER_EXTERNAL_URL`; локально нужен туннель. |
| `TELEGRAM_WEBHOOK_SECRET` | Необязательно: секрет вебхука (буквы, цифры, `_`, `-`). По умолчанию выводится из ключа сессии. |
| `SESSION_SECRET` | Необязательно: ключ подписи cookie входа. По умолчанию выводится из `SUPABASE_KEY`. |

Таблицы в Supabase (SQL в репозитории нет, вот что ждёт код):
- `users`: `id` (uuid, по умолчанию генерируется), `login` (**уникальный**: именно он даёт «один номер — один аккаунт»), `pass`, `name`, `avatar`, `avatar_v` (по умолчанию 0), `recovery` (необязательно: без неё не работает восстановление пароля), `nick` (**уникальный и обязательный при регистрации**: a-z, 0-9, `_`, 3–20 знаков; колонку и индекс создаёт блок SQL ниже, без неё вход и регистрация не работают).
- `reviews`: `user_id` (внешний ключ на `users`), `film`, `title`, `stars`, `text` (по умолчанию пустая), `at`; **уникальная пара** `user_id, film`.
- `replies`: `id` (uuid), `film`, `review_user`, `user_id` (внешний ключ на `users`), `text`, `at`; удаляются вместе с отзывом (каскад по паре `review_user, film`).
- Друзья и истории (необязательно: без таблиц блок в профиле отвечает «пока не включены»; колонка `nick` нужна всегда): `friends`: `a` и `b` (внешние ключи на `users`, каскад), `status` (`pending` / `ok`), `at`, первичный ключ `a, b`; `stories`: `id` (uuid), `user_id` (внешний ключ на `users`, каскад), `photo` (JPEG в base64), `text`, `at`. История живёт 24 часа, видна друзьям и автору.

```sql
alter table public.users add column if not exists nick text;
create unique index if not exists users_nick_key on public.users (nick);

create table if not exists public.friends (
  a uuid not null references public.users(id) on delete cascade,
  b uuid not null references public.users(id) on delete cascade,
  status text not null default 'pending',
  at timestamptz not null default now(),
  primary key (a, b)
);
create index if not exists friends_b on public.friends (b);

create table if not exists public.stories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  photo text not null,
  text text not null default '',
  at timestamptz not null default now()
);
create index if not exists stories_user_at on public.stories (user_id, at desc);

-- закрыть таблицы для публичных ключей: политики не нужны, сервер ходит секретным ключом (он RLS обходит)
alter table public.friends enable row level security;
alter table public.stories enable row level security;

-- API Supabase держит схему в кэше: сообщаем ему о новых таблицах
-- права серверной роли: в новых проектах Supabase таблицы, созданные через SQL, их сами не получают
grant usage on schema public to service_role;
grant select, insert, update, delete on public.friends, public.stories to service_role;
grant select, insert, update, delete on public.users to service_role;

notify pgrst, 'reload schema';
```

Ошибка с кодом 42501 («нет прав») значит одно из двух: у роли `service_role` нет прав на таблицы (помогают строки `grant` выше) или в `SUPABASE_KEY` лежит публичный ключ вместо секретного `sb_secret_…`. Ошибка с кодом PGRST205 значит, что API Supabase ещё не обновил схему: выполните `notify pgrst, 'reload schema';`.

Если Supabase предложит «Запустите и включите RLS», выбирайте его. То же стоит включить и на старых таблицах (там пароли и отзывы), если ещё не включено: `alter table public.users enable row level security;`, затем `reviews` и `replies`. Сайт от этого не пострадает, пока в `SUPABASE_KEY` секретный ключ `sb_secret_…`, а не публичный.

Заголовок `cf-connecting-ip` считается настоящим адресом человека для лимитов: это верно на Render (перед ним Cloudflare). На другом хостинге без Cloudflare его можно подделать.

## Проверка

```bash
npm test
```

Проверка в браузере: два эмулированных телефона (iPhone и Samsung) в одной комнате. Один раз перед первым запуском:

```bash
npm install && npx playwright install chromium
```

```bash
npm run test:e2e
```

## Ограничения

- Netflix, Кинопоиск и другие сервисы с защитой видео синхронизировать нельзя: нужна прямая ссылка на файл или сам файл.
- Комната по приглашению закрыта только длинной случайной ссылкой: кому её переслали, тот и войдёт.
- Голосовые записываются только по https (на Render это так). Фото и голосовые хранятся в памяти сервера: до 2 МБ файл, до 20 МБ на комнату (старые файлы пропадают), до 150 МБ на весь сервер.
- Чат помнит последние 200 сообщений комнаты, пока в ней кто-то есть; когда все вышли, история пропадает.
- Комнаты хранятся в памяти сервера: при его перезапуске нужно заново войти в комнату.
