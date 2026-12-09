# Защищённый стенд для приёмки

Локальная сборка и скриншоты используют чистые фикстуры PostgreSQL 17. Сведения о рабочем окружении остаются у владельца. Один и тот же SHA передаётся запуску и проверке. Для повторной приёмки смените SHA, каталог снимков и временный пароль.

Снимки браузерной проверки с фиктивными ответами скачиваются из артефакта `test-cashier-screenshots` в Actions нужного SHA. Они доступны 30 дней после запуска. Полный пакет на PostgreSQL собирается по инструкции ниже.

## Windows

1. В отдельной локальной PostgreSQL запустите `node scripts/local-preview.mjs --demo-sales`. Укажите `CHICKENFIT_PREVIEW_PG_PORT` и пароль локальной базы. Дождитесь ответа `http://127.0.0.1:3159/pos`.
2. Из чистой рабочей копии того же SHA запустите `node scripts/capture-review.mjs PATH SHA`, где `PATH` — закрытый каталог вне Git. Скрипт проверяет видимую версию и сохраняет восемь PNG и `capture.json` с SHA и хешами. Настольный снимок 1920×1080, вертикальный 1080×1920, телефон открывается в отдельном профиле Chromium.
3. `node tests/e2e/demo-sales.mjs` запускайте до тестов, которые записывают оплаты. Для него требуется отдельная свежая демо-база.

## Vercel Sandbox

1. Укажите точные ID проекта и команды из Vercel API `/v9/projects/PROJECT_ID` для флагов `--project` и `--scope`. У Sandbox флаг `--scope` принимает ID аккаунта проекта.
2. Создайте временную среду через `vercel sandbox create --name NAME --timeout 45m --vcpus 2 --non-persistent --publish-port 3102`. Получите адрес через `vercel sandbox domain NAME 3102`. Sandbox завершит сессию по указанному лимиту.
3. Из выбранного Git-коммита соберите `git archive --format=tar.gz --output=candidate.tar.gz SHA`. Проверьте, что архив содержит только отслеживаемые файлы и пример env. Передайте архив через `vercel sandbox cp ./candidate.tar.gz NAME:/vercel/sandbox/candidate.tar.gz`. На Windows для локальной части копирования используйте относительный путь, так как CLI читает двоеточие как разделитель Sandbox.
4. Распакуйте архив через `vercel sandbox exec [флаги] NAME tar -xzf /vercel/sandbox/candidate.tar.gz -C /vercel/sandbox`. Запустите `vercel sandbox exec --detach [флаги] NAME bash /vercel/sandbox/scripts/host-review-preview.sh SHA ORIGIN`. Команда создаёт синтетическую PostgreSQL, собирает приложение через lockfile и открывает один защищённый порт. Пакет embedded-postgres ставится отдельно от приложения.
5. Скопируйте снимки и манифест в `NAME:/tmp/chickenfit-review/ChickenFitPreview/screenshots` командой `vercel sandbox cp --recursive`. Заберите `NAME:/tmp/chickenfit-review/ChickenFitPreview/review-access.json` в закрытый каталог. Передайте пароль владельцу вне Git.
6. Запустите `node scripts/verify-hosted-review.mjs ORIGIN ACCESS_FILE SHA`. Скрипт проверяет закрытый доступ к страницам и файлам, запуск кассы без связи после входа, соответствие восьми снимков манифесту и SHA. Владелец открывает `/access` для входа, `/review` для галереи и `/pos` для рабочих сценариев.

Флаги доступа указывайте перед именем Sandbox в командах `sandbox exec`. Сохраните адрес, точное время закрытия и результат в [пакете проверки](review-current.md). Ссылка после истечения срока воспроизводится этим порядком. Для проверки на работающей кассе следуйте [порядку выпуска](release.md).
