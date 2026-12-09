# Установка, окружения, тесты

## С нуля с тестовой базой

Установите Git, Node.js 24 и Docker с Compose. Клонируйте репозиторий, откройте его каталог и запустите следующие команды.

```powershell
npm.cmd ci
docker compose up -d --wait
$env:CHICKENFIT_PREVIEW_PG_PORT = '55433'
$env:CHICKENFIT_PREVIEW_PG_PASSWORD = 'chickenfit-preview'
npm.cmd run preview:local
```

В macOS и Linux используйте `npm` и задайте эти же две переменные через `export`. Скрипт создаёт тестовую базу из миграций и наполняет её каталогом из Git. Откройте [кассу](http://127.0.0.1:3100/pos). Тестовые PIN приведены ниже. Запись идёт в PostgreSQL на `127.0.0.1:55433`. Данные контейнера хранятся в томе `preview-pg`. Для обычной остановки используйте Ctrl+C в окне приложения и `docker compose stop`.

В отдельном терминале выполните `npm run check:access`. Для параллельной установки добавьте `-- --isolated` к командам запуска и проверки. Эта касса открывается на порту 3110.

### Демо отчётов с продажами

Из свежей копии ветки с фикстурой запустите `npm ci` и `docker compose up -d --wait`. Укажите `CHICKENFIT_PREVIEW_PG_PORT=55433` и `CHICKENFIT_PREVIEW_PG_PASSWORD=chickenfit-preview` как в примере выше. Команда `npm run preview:local -- --demo-sales` откроет отдельную [тестовую кассу](http://127.0.0.1:3159/pos) с PostgreSQL `cf_preview_demo_sales`. Войдите тестовым администратором и откройте «Отчёты». Режим использует локальную PostgreSQL и исходники из Git.

Фикстура добавляет три чека на каждую из трёх последних календарных дат Самарканда. За день в зале оплачены наличными порции супа по 18 000 сум. Число порций равно номеру дня недели (понедельник — 1, воскресенье — 7). Самса с собой оплачена через Click / Payme на 28 000 сум. Курица с гарниром оплачена через Click / Payme на 35 000 сум, включая 8 000 сум за доставку. Дневной итог равен 63 000 сум плюс стоимость супа. Повторный запуск добавляет только ещё не заполненные даты. Продажи прошлых дней и изменения оператора сохраняются, поэтому в ранее использованной базе итог недели может быть выше контрольного.

Для автоматической сверки на свежей демонстрационной базе выполните в другом терминале `npx playwright install chromium`, затем `node tests/e2e/demo-sales.mjs`. Тест проверяет на размерах телефона и ноутбука отчёты «Сегодня», «Вчера» и «7 дней», сверяя ответ PostgreSQL, экран и CSV с контрольными суммами. Пользовательские операции в демонстрационной базе меняют отчёты, поэтому проверку запускайте до ручного тестирования. Для проверки повторного наполнения выполните `psql -h 127.0.0.1 -p 55433 -U postgres -d cf_preview_demo_sales -f tests/integration/demo-sales.sql`. Укажите тот же пароль локальной PostgreSQL. SQL-тест откатывает временные изменения.

## Проверка доступа

Запускайте команду из текущего рабочего каталога перед задачей, которая зависит от базы.

| Команда | Что подтверждает |
|---|---|
| `npm run check:access` | Страница кассы и фактическое получение каталога из локальной базы |
| `npm run check:access -- --isolated` | Те же проверки для локальной кассы на 3110 |
| `npm run check:access -- --production` | Доступ к нужному проекту Vercel и чтение внутреннего каталога рабочей Supabase |

Для рабочей проверки установите Vercel CLI и Supabase CLI с поддержкой `db query --remote --read-only` и войдите через `vercel login` и `supabase login`. Результат по каждому сервису выводится в JSON. `blocked` означает сбой конкретной проверки, код завершения 1. Проверка чтения подтверждает только доступ к чтению.

## Локальная проверка ERP на этом Windows-компьютере

Откройте [кассу](http://127.0.0.1:3100/pos). Тестовый PIN администратора — `12345678`, кассира — `1234`. Раздел «Кухня» работает в той же кассе и с тем же входом. Для отдельного устройства есть [экран кухни](http://127.0.0.1:3100/kds) и тестовый PIN `0000`.

Чтобы запустить проверочную сборку после перезагрузки, откройте PowerShell в папке `chicken-fit-cafe-erp` и выполните `npm.cmd run preview:local`. Браузер открывает кассу и отправляет запросы через один адрес. Сборка использует отдельный PostgreSQL 17 из `%LOCALAPPDATA%\ChickenFitPreview` и базу `cf_preview`. Превью доступно только с этого компьютера. Кухня в этой среде получает изменения при опросе с интервалом до 15 секунд. Здесь используются примеры заказов и каталог из Git. Изменения в кассе сохраняются между запусками.

Для проверки другой ветки рядом с открытой кассой выполните `npm.cmd run preview:local -- --isolated` из её рабочего каталога. Вторая сборка доступна по `http://127.0.0.1:3110/pos` и сохраняет операции и фотографии в отдельных местных хранилищах.

`node tests/e2e/drawer-arbitration.mjs` проверяет на этой сборке одновременное открытие смены с двух устройств без сети, повтор после потери ответа, оплату и отдельный пересчёт второй кассы.

Для воспроизведения проверок `npm.cmd run check` собирает приложение и запускает проверки типов, линтер и модульные тесты. При запущенной локальной сборке `node tests/e2e/local-operations.mjs` проводит тестовую продажу, выдачу на кухне, закрытие смены и операции с долгом. `node tests/e2e/pos-layout.mjs` проверяет портретный экран, часы и полноэкранный режим. Для установленного Chrome задайте `$env:CHROME = 'C:/Program Files/Google/Chrome/Application/chrome.exe'`.

В кассе откройте «Настройки» → «Обмен с сервером», чтобы увидеть время ответа, очередь и записи, требующие проверки. В «Отчётах» откройте «Как сходится выручка» и сравните сумму блюд, доставки и записей без детализации с выручкой. Команда `node tests/e2e/recovery-review.mjs` проверяет в Chrome потерю ответа после принятой оплаты, перезагрузку кассы и повтор с тем же номером операции. Тест подменяет ответы сервера и проверяет очередь устройства.

## С нуля (macOS / Linux)
```bash
git clone https://github.com/SharipovAkhror/chicken-fit-cafe.git && cd chicken-fit-cafe
nvm install && nvm use          # Node 24 (.nvmrc; package.json engines 24.x; так же в CI и Vercel)
npm ci
cp .env.example .env.local      # заполнить, см. ниже; без него касса работает в режиме «Только локально»
npm run dev                     # http://localhost:3000/pos
npm run check                   # lint (0 warnings) + typecheck + unit + build
```
Внимание: с реальными значениями в `.env.local` локальная касса пишет в **прод-БД**. Для экспериментов —
тестовый сотрудник ([`operations.md`](operations.md#тестовый-сотрудник)) или пустой `.env.local`.

CLI (по необходимости, вход под аккаунтом владельца): `gh auth login`, `npm i -g vercel && vercel login`,
Supabase CLI (`brew install supabase/tap/supabase` или `npx supabase`) + `supabase login`, `psql` 17.
Для неинтерактивной работы те же CLI берут токены из `GH_TOKEN`, `VERCEL_TOKEN`, `SUPABASE_ACCESS_TOKEN`
(создаются в настройках аккаунта; в репозиторий не класть).

## Переменные окружения и секреты
Значения в репозитории не хранятся. Секретов GitHub Actions и переменных репозитория нет (`gh secret list`, `gh variable list` — пусто).

| Имя | Где задана | Зачем | Где взять |
|---|---|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Vercel Production; `.env.local` | адрес проекта Supabase (касса, keepalive, гостевое меню) | Supabase → Project Settings → Data API (Project URL) |
| `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` | Vercel Production; `.env.local` | публичный ключ клиента (доступ ограничен RLS + RPC) | Supabase → Project Settings → API Keys → Publishable key |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | не задана | гостевое меню читает меню из БД, только если задана; иначе `content/menu.json` (issue #8) | Supabase → API Keys (legacy anon) |

- **Preview (Vercel):** те же два имени привязаны к удалённой ветке `rebuild/v2`, т. е. фактически не заданы → превью работает
  «Только локально» (issue #13). Превью-URL закрыты Vercel Authentication (SSO), прод-домен открыт.
- **CI:** секретов нет. Job `e2e` подставляет фиктивные `NEXT_PUBLIC_SUPABASE_*` прямо в `ci.yml` (RPC мокаются в браузере).
- **Keepalive** (бесплатный Supabase засыпает): Vercel Cron из `vercel.json` (ежедневно 05:00 UTC) и
  `.github/workflows/supabase-keepalive.yml` (03:00 UTC каждые 2 дня) дёргают публичный `GET /api/keepalive`
  (чтение `categories`). Секретов и `CRON_SECRET` не нужно.
- Управление в Vercel: `vercel link --project chicken-fit-cafe --scope akhrors-projects-fc8c3afa`, затем `vercel env ls`,
  `vercel env pull .env.local --environment=production`, `vercel env add <ИМЯ> production`. После изменения env — новый деплой.

Только для операций, вне репозитория и Vercel:

| Имя | Зачем | Где взять |
|---|---|---|
| `DATABASE_URL` | прод-БД для `supabase db push --db-url` и `psql` (миграции, SQL-runbook'и) | Supabase → Connect → Session pooler (IPv4); пароль — Project Settings → Database (там же сброс) |
| `TEST_PIN` | `tests/e2e/real-supabase-e2e.mjs` под тестовым сотрудником | задаётся при создании тестового сотрудника |
| PIN сотрудников | вход в `/pos`, `/kds`; readonly-проверка прода | у владельца; в БД только bcrypt-хеш (см. `SECURITY.md`) |

Переменные тестовых скриптов: `BASE` (URL приложения), `SHARE` (URL гостевого меню), `SHOTS` (папка скриншотов,
по умолчанию `test-results/shots`), `CHROME` (путь к браузеру; иначе `/usr/bin/google-chrome` или chromium Playwright —
`npx playwright install chromium`), `ADMIN_PIN`, `TEST_PIN`, `TABLE`, `LOCAL_PG`, `PGHOST`/`PGUSER`/`PGPASSWORD`/`PGDATABASE`.

## Тесты
| Команда | Что | Нужно |
|---|---|---|
| `npm run check` | lint, typecheck, unit (Vitest), build | — |
| `npm run test:migrations` | stub Supabase → фикстура прод-схемы → все миграции ×2 → SQL-тесты | Postgres 17 |
| `npm run test:pg` | импорт legacy-фикстуры через `pos_apply_mutation` (после `test:migrations`) | Postgres 17 |
| `npm run test:e2e` | Playwright smoke всех экранов с моком RPC, реальную БД не трогает | `npm run build && npx next start -p 3100` |
| `node tests/e2e/real-supabase-readonly.mjs` | прод: вход, pull, отчёты, выход — без записи заказов | `BASE`, `SHARE`, `ADMIN_PIN` |
| `node tests/e2e/real-supabase-e2e.mjs` | пишет в прод-БД как тестовый сотрудник (`dev_test`); запускать осознанно | `TEST_PIN`, затем очистка |

Для пробного импорта проверенных оплаченных чеков задайте `ERP_RECOVERY_FIXTURE` с обезличенными `orders` и `keys`. При наличии связанных смен задайте `ERP_RECOVERY_SHIFTS` с их `keys`. Тест принимает только `127.0.0.1:55432` и БД `cf_migration_test`. Он сверяет суммы по дням и повторную загрузку, затем откатывает транзакцию.

Локальный Postgres 17 для миграций — любой из вариантов:
```bash
# Docker
docker run -d --name cf-pg -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:17
export PGHOST=localhost PGUSER=postgres PGPASSWORD=postgres PGDATABASE=cf_migration_test
npm run test:migrations && npm run test:pg
# или системный кластер (Debian/Ubuntu): без PGHOST скрипты ходят через `sudo -u postgres`
sudo service postgresql start && npm run test:migrations && npm run test:pg
```

В PowerShell с установленным Git for Windows и клиентом PostgreSQL задайте те же `PG*` переменные через `$env:`, затем выполните `& 'C:/Program Files/Git/bin/bash.exe' supabase/tests/run-local.sh` и `npm.cmd run test:pg`. Укажите порт своего локального PostgreSQL в `PGPORT` (у Compose выше это `55433`).
