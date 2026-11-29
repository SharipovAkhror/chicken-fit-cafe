# Chicken Fit Cafe

Касса и гостевое QR-меню кафе Chicken Fit в Самарканде. Касса ведёт столы, заказы, оплаты и смены, печатает чеки и формирует отчёты. Она работает офлайн и синхронизирует данные устройств через Supabase.

| Раздел | Назначение |
|---|---|
| [Касса](https://chicken-fit-cafe.vercel.app/pos) | Столы, заказы, оплата, смены и отчёты. Вход по PIN. |
| [Экран кухни](https://chicken-fit-cafe.vercel.app/kds) | Заказы в работе. Вход по PIN. |
| [Резервная копия](https://chicken-fit-cafe.vercel.app/backup) | Экспорт данных текущего устройства в JSON. |
| Гостевое меню | [Русский](https://chicken-fit-cafe.vercel.app/), [O‘zbekcha](https://chicken-fit-cafe.vercel.app/uz), [English](https://chicken-fit-cafe.vercel.app/en). |

## Разработка

Нужны Node.js 24 и npm. В свежей копии репозитория без настроек рабочего Supabase выполните:

```sh
npm ci
npm run check
npm run dev
```

Откройте [локальную кассу](http://localhost:3000/pos). Без переменных Supabase касса работает в локальном режиме, а гостевое меню берёт данные из `content/menu.json`.

- [Установка и тесты](docs/setup.md) для Windows, macOS и Linux.
- [Архитектура](docs/architecture.md), [модель данных](docs/data-model.md) и [карта кода](AGENTS.md).
- [Рабочие процедуры](docs/operations.md), [миграции](docs/migrations.md) и [релиз и откат](docs/release.md).
