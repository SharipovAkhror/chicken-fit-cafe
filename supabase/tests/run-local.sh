#!/usr/bin/env bash
# Прогон миграций на локальном Postgres 17: stub Supabase -> фикстура прод-схемы -> все миграции -> повтор (идемпотентность) -> SQL-тесты.
# Подключение: если задан PGHOST (напр. Docker: PGHOST=localhost PGUSER=postgres PGPASSWORD=postgres) — обычный psql;
# иначе локальный кластер через `sudo -u postgres`.
set -euo pipefail
cd "$(dirname "$0")/.."
DB=cf_migration_test
case "${PGHOST:-localhost}" in
  localhost|127.0.0.1|::1) ;;
  *) echo 'Migration tests require a local PostgreSQL host.' >&2; exit 1 ;;
esac
if [[ -n "${PGHOSTADDR:-}" || -n "${PGSERVICE:-}" ]]; then
  echo 'Unset PGHOSTADDR and PGSERVICE before running migration tests.' >&2
  exit 1
fi
if [ -n "${PGHOST:-}" ]; then as() { "$@"; }; else as() { sudo -u postgres "$@"; }; fi
as dropdb --if-exists "$DB"
# Match Cyrillic case handling even on Windows clusters initialized with the C locale.
as createdb --template=template0 --encoding=UTF8 --locale-provider=icu --icu-locale=ru-RU "$DB"
run() { as psql -q -v ON_ERROR_STOP=1 -d "$DB" -f "$1"; }
run tests/00_local_supabase_stub.sql
run tests/01_prod_state_fixture.sql
for f in migrations/*.sql; do echo "apply $f"; run "$f"; done
echo "re-apply (idempotency)"; for f in migrations/*.sql; do run "$f"; done
shopt -s nullglob
for f in tests/0[2-9]_*.sql tests/[1-9][0-9]_*.sql; do echo "test $f"; run "$f"; done
echo "ALL MIGRATION TESTS PASSED"
