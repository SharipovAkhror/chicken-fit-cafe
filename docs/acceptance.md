# Приёмка Chicken Fit

## С чего начать

```sh
git clone --branch product/next https://github.com/SharipovAkhror/chicken-fit-cafe.git
```

Рабочая касса выпускается из `main`. Текущий кандидат — `product/next`. Требования и очередь собраны в [текущей работе](current.md). Проверки конкретной сборки находятся в Actions, исторические результаты — в [статусе](status.md).

> Chicken Fit, ветка `product/next`. Прочитай `AGENTS.md` и `docs/current.md`. Возьми следующий доступный пункт и зафиксируй результат проверки.

| Порядок | Задача | Условие завершения |
| --- | --- | --- |
| Регрессия на каждом кандидате | [Демо с продажами #31](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/31) | Локальный прогон на синтетической PostgreSQL подтвердил отчёты за сегодня, вчера и неделю, экран и CSV. Повтор на новом SHA выполняется в CI. Перед передачей владельцу откройте тот же отчёт на общем стенде и укажите время доступности. |
| До повторной приёмки, можно параллельно | [Дни и пропуски продаж #32](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/32), [товары, категории и фото #33](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/33) | Воспроизвести и проверить потери при сохранении, сверить деньги по дням и проверить повтор после сбоя на отдельной PostgreSQL. Рабочие инциденты сверить по исходным данным в режиме чтения. |
| Повторная приёмка | [Владелец и кассир #27](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/27), [среда #13](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/13) | Продажи в отчётах, доставка со звуком, весы, чек и X/Z на оборудовании кафе. В Issue указаны сборка, участник и результат каждого сценария. |
| После приёмки и согласия | [Выпуск #28](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/28), [смена PIN #4](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/4) | Репетиция восстановления от 04.12 пройдена. Для выпуска нужны актуальные доказательства, точка отката, CI выпускаемого SHA, согласие и проверка после выкладки. |
| Сверка данных | [Каталог #29](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/29), [старые чеки #5](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/5), [журнал денег #25](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/25) | Сверка с фактическим меню, историей и расчётами. Возврат скрытых блюд в рабочую БД после согласования и применения защиты от старой автосверки `20261129000500`. |
| После ERP | [Дизайн и бренд #26](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/26), [фото #7](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/7) | Проверка интерфейса с кассиром, согласование брендбука и материалов сайта и меню. |
| По решению владельца | [Ревизия #34](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/34) | Указать результат проверки спорного файла, ветки или копии в [ревизии](repository-review.md) и сохранить способ восстановления перед удалением. |

## Проверки

После `npm ci` запустите `npm run check`. Проверку путей и доказательств можно выполнить отдельно через `npm run check:handoff -- --github`. GitHub Actions также выполняет `npm run test:migrations`, `npm run test:pg`, `npm run test:e2e` с подставным RPC и `npm run test:e2e:postgres` с двумя браузерами на отдельной PostgreSQL. Для локального прогона запустите [тестовую кассу](setup.md#с-нуля-с-тестовой-базой) с `--isolated` и задайте `BASE=http://127.0.0.1:3110`. Рабочий доступ проверяется отдельно через `npm run check:access -- --production`. Для приёмки владельцем, оборудования и восстановления рабочего дампа сохраняйте фактический результат, сборку и окружение.

Для [#32](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/32) команда `node tests/e2e/local-operations.mjs` проверяет офлайн-оплату с потерей ответа сервера, повтор той же операции и один чек в истории, отчёте и CSV второй кассы. Границы суток и чеки без подтверждённого дня проверяются SQL-тестами.

Для [#33](https://github.com/SharipovAkhror/chicken-fit-cafe/issues/33) команда `node tests/e2e/catalog-ids.mjs` проверяет совпадающие названия с двух устройств, повтор после потери ответа, выход без сети и отправку очереди после нового входа. `node tests/e2e/catalog-storage-rejection.mjs` проверяет перенос существующего блюда с сохранением ID, замену фото, отказ оригинала или миниатюры, перезагрузку, чистый браузер и гостевое меню. Защиту от старого импорта проверяет `supabase/tests/13_tests_backup_restore.sql`. Инциденты на рабочем терминале требуют отдельной сверки.

[Сценарий смены на оборудовании кафе](field-acceptance.md) содержит шаги, ожидаемые результаты и порядок фиксации сбоев. Оцените также читаемость на портретном Windows-терминале, часы в полноэкранном режиме и системную настройку уменьшения движения.
