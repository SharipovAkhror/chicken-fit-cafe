# Релиз и откат

## Окружения
| | Откуда | База |
|---|---|---|
| Прод | push в `main` → Vercel Git integration → https://chicken-fit-cafe.vercel.app | прод Supabase (env Production) |
| Preview | ветка или PR → URL Vercel Preview | сборка Git Preview отключает переменные клиентского Supabase |
| Стенд для смены | [Защищённый просмотр](review-preview.md) конкретного SHA | отдельная PostgreSQL с фикстурами |
| Локально | `npm run dev` | что в `.env.local` (осторожно: прод) |

Переменные — [`setup.md`](setup.md#переменные-окружения-и-секреты). Список деплоев: Vercel → проект `chicken-fit-cafe` → Deployments,
`vercel ls chicken-fit-cafe --prod --scope akhrors-projects-fc8c3afa` или
`gh api "repos/SharipovAkhror/chicken-fit-cafe/deployments?environment=Production" --jq '.[]|[.sha[0:7],.created_at]|@tsv'`.

## Релиз
1. В [PR #35](https://github.com/SharipovAkhror/chicken-fit-cafe/pull/35) зафиксируйте проверенный SHA `product/next`. Дождитесь успешных проверок сборки, миграций, браузерных тестов и сценариев на PostgreSQL. Запишите результат [очной приёмки](field-acceptance.md).
   Выполните `npm run check:access -- --production` перед работой с рабочим окружением. Проверьте восстановление свежей копии базы в отдельном окружении. [Резервное копирование и восстановление](operations.md#восстановление-из-json-бэкапа)
2. Получите согласие владельца на выпуск перед изменением рабочей базы. Сверьте миграции на восстановленной копии и запишите текущий рабочий деплой как цель отката. Примените новые миграции в Supabase **до** мержа. [Порядок миграций](migrations.md#применение-в-прод-supabase-ikvontqurgzopdmsdmla)
3. После успешной проверки миграций выполните merge PR или `git checkout main && git merge --ff-only <ветка> && git push origin main`.
4. Vercel собирает прод (~1 мин); дождаться `READY` (дашборд или `vercel ls … --prod`).
5. Проверка:
   ```bash
   for p in pos kds backup ""; do curl -s -o /dev/null -w "%{http_code} /$p\n" https://chicken-fit-cafe.vercel.app/$p; done  # все 200
   BASE=https://chicken-fit-cafe.vercel.app SHARE=https://chicken-fit-cafe.vercel.app/ ADMIN_PIN=… node tests/e2e/real-supabase-readonly.mjs
   ```
   Записать id нового прод-деплоя в журнал ниже.
6. На кассе при рабочей связи перезагрузить вкладку. Проверить синхронизацию и повторный запуск без сети на контрольном терминале с действующей сессией. [Приёмка при сбоях](resilience.md)

## Архив перед выпуском

Владелец получает строку подключения через Supabase → Connect и задаёт `DATABASE_URL` в приватном окружении. Подключение должно позволять экспорт БД. Доступ через SQL API в режиме чтения используется для сверки. На 13 декабря `supabase backups list --remote=ikvontqurgzopdmsdmla` не показал доступных физических копий.

1. Сохраните логический дамп `pg_dump --format=custom --file=production.dump "$DATABASE_URL"` и копию файлов бакета `menu-photos` в закрытом хранилище. Получите список имён и размеров из `storage.objects` в режиме чтения. Сверьте копию по именам, размеру и SHA‑256, сохраните манифест. Дополнительно сохраните JSON с исходного кассового устройства. [Что содержит JSON](operations.md#восстановление-из-json-бэкапа).
2. Проверьте оглавление через `pg_restore --list production.dump`. В отдельной PostgreSQL 17 восстановите схемы приложения `public` и `supabase_migrations` с `--no-owner --no-privileges --exit-on-error --single-transaction`. Для обычной PostgreSQL подготовьте роли и схемы из [локальной заглушки Supabase](../supabase/tests/00_local_supabase_stub.sql), создайте `supabase_migrations` и установите `pgcrypto` и `uuid-ossp` в схему `extensions`. При восстановлении управляемых служб используйте отдельный проект Supabase.
3. Сверьте число заказов, строк, смен, суммы оплаченных заказов и журнал миграций. Примените кандидатные миграции к восстановленной копии по [журналу](migrations.md). Повторите сверку, проверьте ожидаемые изменения каталога, действующий рабочий клиент и кандидат. В отдельном Storage восстановите файлы по исходным путям и сравните хеши и загрузку оригиналов и миниатюр.
4. В #28 запишите дату копии, SHA кандидата, результат восстановления базы и Storage, точку отката и итог совместимости старого клиента. Путь и контрольные суммы рабочего архива храните у владельца.

## Откат
- **Код:** Vercel → Deployments → нужный прод-деплой → ⋯ → **Instant Rollback** (без пересборки), или
  `vercel rollback <dpl_id или URL> --scope akhrors-projects-fc8c3afa`. После отката Vercel перестаёт автоматически
  выводить новые пуши в `main` на прод-домен — вернуть: «Undo Rollback» в дашборде или `vercel promote <dpl_id> --scope …`.
- **Цель отката:** перед выкладкой снимите ID и SHA деплоя, обслуживающего рабочий домен. Сверка 9 декабря дала `dpl_ABvgcox6vobA4goGvVYjiDurjUd2` (`1b1ae83`, Ready). Перепроверьте его перед использованием. Без доступа к Vercel откат кода проходит отдельным согласованным revert PR.
- **БД:** автоматический откат Vercel меняет только приложение. Перед выпуском прогоните старый клиент на тестовой базе после миграций. В частности, старый клиент должен корректно обработать отказ новой строки кофе без размера, а команда должна заранее определить, как временно снять новый кофе с продажи при откате. Ручное изменение схемы или данных согласуется отдельно.
- **Данные устройства:** IndexedDB `cf2` и ключи v1 в localStorage не удаляются; `/backup` даёт JSON-копию.

## Журнал прод-деплоев
| Дата (UTC+5) | Коммит | Деплой | Что |
|---|---|---|---|
| 03.10.2026 | `74ab3bb` | `dpl_BrqYthiJSCDCiYwdgECR7sdL9JJZ` | v2.0 (переход с v1; v1 — `dpl_DtNZzsEdt2aSZUtMJ9pT7aH8Vayj`, тег `pre-v2`) |
| 04.10.2026 01:16 | `b225f30` (ux/v2.1 → main, ff) | `dpl_s8M5f2VMgYi1PgQLdXyWhkj1raYb` | v2.1–v2.3: типы товаров, правка позиций, аудит цены (0010 применена до деплоя), редизайн, чистка репо. Откат → `dpl_BrqYthiJSCDCiYwdgECR7sdL9JJZ` |
| 04.10.2026 01:20 | `c22918b` | `dpl_13dfRaq2kwoCaT3SvWwUt8uUV87h` | только docs/тесты |
| 04.10.2026 01:26 | `48ab237` | `dpl_5YgQTqbiKenXDrKoJ86e32izJoyc` | только docs (Issues, шаблон PR) |
| 04.10.2026 01:38 | `ecfafb1` | `chicken-fit-cafe-mod49awb1-…vercel.app` | только docs (setup/env, runbook'и), скрипты тестов |
| 04.10.2026 01:47 | `d403800` | `dpl_9P2KGDskBYftHEuscq7uqJhoS2mv` | только docs (история миграций выровнена) |
| 04.10.2026 15:20 | `ceac3c6` | `dpl_H2dsGiR13Mym5giz8xh1owHFz5bi` (`chicken-fit-cafe-pgglekcnx-…vercel.app`) | fix: оплата закрывает заказ и освобождает стол; печать только по выбору; метрики чека v1. Без миграций. Откат → `d403800` (`dpl_9P2KGDskBYftHEuscq7uqJhoS2mv`) |
| 04.10.2026 15:23 | `49161e0` | `dpl_AZKD6asHkNdKfPLC86XczNPEqxyk` (`chicken-fit-cafe-hzrkdo355-…vercel.app`) | только docs (запись деплоя `ceac3c6`) |
| 07.10.2026 23:45 | `063b559` (PR #14 `ux/v3` → main, merge commit) | `dpl_4UXbrK3NmP8GCDY8orR1QM9H6XvH` (`chicken-fit-cafe-isllgfam5-…vercel.app`) | v3: редизайн кассы, показатели зала, состояния и таймеры столов, отмена/возобновление без PIN, фото блюд в Storage, гостевое меню из БД; fix чека 80 мм (`68601c0`, по центру ленты). Миграции 0011–0014 применены до мержа (23:42). Закрыты #6 #8 #9 #10 #11 #12. Бэкап перед деплоем — схема `backup_20261007` в прод-БД. Сверка после деплоя: 383 заказа, 33 379 770 сум, 1119 позиций — совпадает; тестовые чеки отрендерены с CSS прода (`receipt-render.mjs`): 72 мм по центру листа 80 мм, правая колонка не обрезана. Откат → `dpl_AZKD6asHkNdKfPLC86XczNPEqxyk` |

## Перенос с v1 (выполнен 03.10.2026; путь спасения остаётся в коде)
При открытии v2 на устройстве со старыми данными снимок localStorage уходит в IndexedDB и на сервер, после входа — импорт
(`source='legacy_rescue'`) и сверка по дням в разделе «Бэкап». Проверка в SQL:
```sql
select count(*), max(received_at) from legacy_snapshots;
select business_date, count(*), sum(total_amount) from orders where source = 'legacy_rescue' group by 1 order by 1;
```
