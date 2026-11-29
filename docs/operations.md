# Эксплуатация (runbook'и)

SQL выполнять в Supabase → SQL Editor или `psql "$DATABASE_URL"` ([`setup.md`](setup.md#переменные-окружения-и-секреты)).
Любые записи в прод-БД — только с согласия владельца. PIN не писать в issues, коммиты, чаты; SQL Editor хранит
историю запросов — запрос с PIN после выполнения удалить или использовать `psql`.

## Утренний чек-лист (до первого заказа)
1. `curl -fsS https://chicken-fit-cafe.vercel.app/api/keepalive` → `{"status":"ok"}`. Иначе — «Сбой синхронизации» ниже.
2. На кассе: перезагрузить вкладку `/pos`, в шапке «Синхронизировано»; «Бэкап» → «Скачать бэкап (JSON)» → сохранить вне устройства.
3. Вчерашние смены закрыты (Z-отчёт), открытых старше сегодняшнего дня нет:
   ```sql
   select number, business_date, cashier_name, opened_at from shifts where status = 'open' order by opened_at;
   select max(applied_at) as last_sync from applied_mutations;
   ```
4. Keepalive в GitHub зелёный: `gh run list --workflow supabase-keepalive.yml -L 3`.
Первичная сверка переноса с v1 — issue #5.

## «Заказ не закрывается» / стол занят после оплаты
С 04.10.2026 оплата сама закрывает заказ и освобождает стол. Если стол всё ещё занят — перезагрузить вкладку `/pos` (старая версия
в памяти). Проверка, что оплаты дошли до сервера:
```sql
select order_number, status, payment_status, paid_at
from orders
where public._business_date(paid_at) = public._business_date(now())
order by paid_at desc limit 20;
```
Оплаченные заказы со статусом `sent` (созданные до фикса) касса и отчёты считают закрытыми; выручка учитывается по `payment_status='paid'`.

## Мелкий/неверный шрифт на чеке
Метрики чека — как в v1 (`app/globals.css`, `#receipt-print-wrapper`). Проверить ширину ленты в шапке кассы (кнопка «80mm/58mm»)
и в диалоге печати браузера: масштаб 100 %, поля «Нет», без колонтитулов.
Чек 72 мм печатается по центру листа (на ленте 80 мм — поля по 4 мм, внутри ещё 2 мм), поэтому правый край не уходит
за печатную зону, даже если драйвер отдаёт лист 80 мм. Проверка без принтера:
`npm run build && RECEIPT_OUT=/tmp/rc npx vitest run tests/unit/receipt-fixtures.test.ts && node tests/e2e/receipt-render.mjs /tmp/rc test-results/receipts`
— PNG 203 dpi (как у термопринтера) для листа 80 и 72 мм: длинные названия, крупные суммы, гарнир, весовое блюдо, кухня, Z-отчёт.

## Сбой синхронизации
Индикатор в шапке кассы: «Синхронизировано» · «Отправка · N» · «Офлайн · в очереди N» (нет сети или ошибка — текст во всплывающей
подсказке) · «Ошибка синхр.: N — повторить» (сервер отклонил изменения) · «Только локально» (в сборке нет env Supabase).
1. **Ничего не очищать**: не чистить данные сайта, не переустанавливать браузер. Касса продолжает работать офлайн, всё лежит в IndexedDB `cf2`.
2. Сначала бэкап: «Бэкап» → «Скачать бэкап (JSON)» (или `/backup` без PIN).
3. `curl -s https://chicken-fit-cafe.vercel.app/api/keepalive`:
   - `503 Supabase env missing` → проверить env Production в Vercel (`vercel env ls`), задать и передеплоить;
   - `502` / таймаут → Supabase: Dashboard → статус проекта (на паузе → Restore project), https://status.supabase.com, Logs → Postgres;
   - `200` → проблема на устройстве: сеть, затем кнопка «Ошибка синхр. — повторить»; сессия истекла → выйти и войти по PIN.
4. Повторная «Ошибка синхр.» → текст ошибки в DevTools Console кассы и Supabase → Logs (функция `pos_apply_mutation`); если началось после
   деплоя — откат ([`release.md`](release.md#откат)), очередь сохранится и уйдёт после исправления.
5. Готово, когда индикатор «Синхронизировано», а `max(applied_at)` свежий.

## Восстановление из JSON-бэкапа
Файл `chickenfit-backup-*.json` (формат `chickenfit-backup/1`) содержит снимки localStorage v1, заказы, смены, каталог, категории и очередь текущего устройства. Хранить приватно. В файле могут быть данные клиентов.
1. Открыть `/pos` на нужном устройстве (можно новом), войти по PIN → «Бэкап» → «Загрузить бэкап» → выбрать файл.
2. Касса повторяет операции очереди моложе 59 дней с исходными идентификаторами. Для записей вне этой очереди сервер добавляет только отсутствующие заказы, смены и товары. Восстановленные товары проверяет администратор в разделе «Меню» → «Позиции на проверке».
3. Проверить индикатор синхронизации, список позиций на проверке и сверку заказов по дням в «Бэкап». Серверные запросы приведены в [`release.md`](release.md#перенос-с-v1-выполнен-03102026-путь-спасения-остаётся-в-коде).

Снимок всей БД (вне репозитория, хранить приватно): `pg_dump "$DATABASE_URL" -n public --data-only -f cf-$(date +%F).sql`.
Бэкапы на стороне Supabase — Dashboard → Database → Backups (зависят от тарифа).

## Сверка старого меню и заказов

`node scripts/audit-catalog.mjs --live` сравнивает позиции из истории Git с гостевым меню. Вариант без `--live` выполняется офлайн. Позиции по старым идентификаторам могли быть переименованы, скрыты или отправлены в архив. Сравните название, категорию и продажи перед восстановлением.

Для проверки серверных данных запустите в SQL Editor:

```sql
begin transaction read only;
select count(*) as total,
  count(*) filter (where is_deleted) as archived,
  count(*) filter (where not is_deleted and needs_review) as review,
  count(*) filter (where not is_deleted and not needs_review and available) as available
from public.menu_items;
select count(*) as snapshots, max(received_at) as last_snapshot from public.legacy_snapshots;
select business_date, source, count(*) as orders,
  sum(total_amount) filter (where payment_status = 'paid' and status <> 'cancelled') as revenue
from public.orders where source <> 'dev_test' group by 1, 2 order by 1, 2;
select count(distinct menu_item_id) as auto_hidden_products from public.menu_item_history
where new_values = jsonb_build_object('id', menu_item_id, 'needsReview', true, 'available', false);
commit;
```

Если запись есть только в старом браузере, снимите бэкап через `/backup` на том же устройстве, с тем же профилем Chrome и по тому же исходному адресу сайта.

## Смена PIN
PIN — 4–8 цифр, **уникален среди активных сотрудников** (вход ищет сотрудника по PIN). Сначала задача #4: сид-PIN открыты в
`supabase/migrations/20261003000700_seed_reference.sql`.
```sql
begin;
update public.staff set pin_hash = extensions.crypt('<НОВЫЙ_PIN>', extensions.gen_salt('bf', 10))
 where name = '<Имя, напр. Кассир 1>' and is_active;                                   -- ожидается UPDATE 1
select count(*) from public.staff where is_active and pin_hash = extensions.crypt('<НОВЫЙ_PIN>', pin_hash);  -- должно быть 1
delete from public.staff_sessions where staff_id in (select id from public.staff where name = '<Имя>');      -- выход на всех устройствах
commit;
```
Новый сотрудник: `insert into public.staff(name, role, pin_hash) values ('<Имя>', 'cashier'|'kitchen'|'admin', extensions.crypt('<PIN>', extensions.gen_salt('bf', 10)));`
Уволить — не удалять (на него ссылаются заказы): `update public.staff set is_active = false where name = '<Имя>';` + удалить его `staff_sessions`.

## Тестовый сотрудник
Для `tests/e2e/real-supabase-e2e.mjs`: его записи получают `source='dev_test'` и не попадают в отчёты; доступны только заказы и смены.
```sql
insert into public.staff(name, role, pin_hash, is_test)
values ('Тест E2E', 'cashier', extensions.crypt('<TEST_PIN>', extensions.gen_salt('bf', 10)), true);
```
После прогона — удалить всё, что он создал:
```sql
begin;
create temp table t as select id from public.staff where name = 'Тест E2E' and is_test;
create temp table d as select distinct device_id from public.staff_sessions where staff_id in (select id from t);
delete from public.orders where created_by in (select id from t);            -- позиции и события удаляются каскадом
delete from public.order_events where staff_id in (select id from t);
delete from public.shifts where opened_by in (select id from t);
delete from public.applied_mutations where staff_id in (select id from t);
delete from public.login_attempts where device_id in (select device_id from d);
delete from public.staff where id in (select id from t);                     -- сессии удаляются каскадом
commit;
```

## Отменить или возобновить заказ (v3)
- Отмена: стол → «⋯» → «Отменить заказ…» → (по желанию — причина одним нажатием) → красная «Да, отменить». PIN не нужен; в журнале — кто и когда.
- Ошибка в оплаченном заказе: «Заказы» → заказ → «Возобновить» → красная «Да, возобновить». Только при связи с сервером
  и пока смена этого заказа открыта. После закрытия смены — оформить новый заказ/возврат вне кассы.
- Стол «завис» занятым: «⋯» → «Освободить стол» (черновик удаляется, заказ с номером отменяется с причиной).
- Журнал: `select type, payload, created_at from order_events where order_id = '…' order by created_at;`

## Фото блюд и место в Supabase
- Фото добавляются в «Меню» → блюдо → «Добавить фото» (камера или галерея). Если не грузится — проверить связь; сохранить можно без фото.
- Использование: `select pg_size_pretty(pg_database_size(current_database()));` и
  `select count(*), pg_size_pretty(sum((metadata->>'size')::bigint)) from storage.objects where bucket_id = 'menu-photos';`

## Нагрузка и резервные копии

- В Supabase Free входят 500 МБ БД на проект, 1 ГБ Storage, по 5 ГБ обычного и кэшированного исходящего трафика, 2 млн сообщений Realtime и 200 пиковых соединений. Общее число запросов API не ограничено отдельной квотой. Проект может быть приостановлен после недели простоя. [Тарифы Supabase](https://supabase.com/pricing) · [Расчёт лимитов](https://supabase.com/docs/guides/platform/billing-on-supabase)
- `node scripts/capacity.mjs` считает сценарий для двух устройств по шесть часов в день. За 30 дней опрос каждые 15 сек даёт 86 400 фоновых запросов. Команда `node scripts/capacity.mjs --help` перечисляет параметры. В оценку входят синхронизация и чтения меню. Снимки истории, фото, отчёты и WebSocket-трафик дополнительно видны в разделе Usage. [Метрики трафика](https://supabase.com/docs/guides/platform/manage-your-usage/egress) · [Учёт сообщений](https://supabase.com/docs/guides/platform/manage-your-usage/realtime-messages)
- В Cloudflare D1 Free максимум 500 МБ на одну БД и 5 ГБ на аккаунт, 5 млн прочитанных и 100 тыс. записанных строк в день, окно восстановления 7 дней. Workers Free ограничен 100 тыс. запросов в день. D1 использует SQLite, поэтому PostgreSQL-процедуры, роли и Realtime кассы потребовали бы отдельной реализации. [Лимиты D1](https://developers.cloudflare.com/d1/platform/limits/) · [Тарифы D1](https://developers.cloudflare.com/d1/platform/pricing/) · [Лимиты Workers](https://developers.cloudflare.com/workers/platform/limits/)
- Для Supabase Free провайдер рекомендует регулярный внешний экспорт БД через `supabase db dump`. Храните также отдельную копию объектов `menu-photos` и проверяйте восстановление в отдельной БД. [Резервное копирование Supabase](https://supabase.com/docs/guides/platform/backups)

## Сверка смены и фискальный чек

Рабочее окно в приложении — 17:00–23:00 по Самарканду. При открытии кассы с действующей сессией она проверяет смену. Если компьютер выключили раньше, при следующем подключении сервер закрывает смену временем окончания рабочего окна. При поступлении офлайн-заказов за пропущенный день касса восстанавливает операционную смену в пределах последних 30 дней. Фактический остаток остаётся пустым до ручной сверки. Для работы вне расписания есть ручное открытие.

Операционная сводка кассы рассчитывает ожидаемые суммы по способам оплаты. Фактический остаток наличных вводят после пересчёта. После завершения рабочего окна непроверенная смена остаётся на сверку. Печать из ERP предназначена для внутреннего учёта кафе. Требования к онлайн-ККМ, виртуальной кассе и фискальным чекам описаны в национальной базе законодательства. [Сверка кассы в Odoo](https://www.odoo.com/documentation/19.0/applications/sales/point_of_sale/overview/register.html) · [Правила общепита Узбекистана](https://lex.uz/docs/243233) · [Постановление № 943](https://lex.uz/docs/4603329)

## Тетрадь долгов

Кассир или администратор записывает имя и сумму, при необходимости телефон. Начисления и погашения сохраняются отдельными записями с датой, суммой, остатком и сотрудником. Закрытие означает, что остаток погашен полностью. Запись требует связи с сервером. Движения по тетради доступны в её истории, выручка в отчёте берётся из оплаченных заказов.
