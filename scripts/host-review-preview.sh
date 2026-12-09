#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -ne 2 ]; then
  echo 'Usage: bash scripts/host-review-preview.sh FULL_SHA https://YOUR-SANDBOX.vercel.run' >&2
  exit 2
fi
cd "$(dirname "$0")/.."
export CHICKENFIT_PREVIEW_REVISION="$1"
export CHICKENFIT_SHARE_ORIGIN="$2"
export CHICKENFIT_SHARE_UPSTREAM=http://127.0.0.1:3159
export LOCALAPPDATA=/tmp/chickenfit-review
export CHICKENFIT_PREVIEW_PG_PORT=55433
export CHICKENFIT_PREVIEW_PG_DATA
export CHICKENFIT_PREVIEW_PG_PASSWORD
CHICKENFIT_PREVIEW_PG_PASSWORD="$(node -e "console.log(require('node:crypto').randomBytes(24).toString('hex'))")"
mkdir -p "$LOCALAPPDATA/ChickenFitPreview/screenshots" "$LOCALAPPDATA/deps"
CHICKENFIT_PREVIEW_PG_DATA="$(mktemp -d "$LOCALAPPDATA/pg.XXXXXXXX")/data"

npm ci --no-audit --no-fund
npm install --prefix "$LOCALAPPDATA/deps" --no-save --package-lock=false --no-audit --no-fund embedded-postgres@17.12.0-beta.19

pids=()
cleanup() {
  if [ "${#pids[@]}" -gt 0 ]; then kill "${pids[@]}" 2>/dev/null || true; fi
}
trap cleanup EXIT
node --input-type=module <<'NODE' &
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
const resolve = createRequire(process.env.LOCALAPPDATA + '/deps/package.json').resolve
const { default: EmbeddedPostgres } = await import(pathToFileURL(resolve('embedded-postgres')).href)
const pg = new EmbeddedPostgres({
  databaseDir: process.env.CHICKENFIT_PREVIEW_PG_DATA,
  port: Number(process.env.CHICKENFIT_PREVIEW_PG_PORT),
  user: 'postgres',
  password: process.env.CHICKENFIT_PREVIEW_PG_PASSWORD,
  postgresFlags: ['-h', '127.0.0.1'],
  persistent: false,
})
await pg.initialise()
await pg.start()
console.log('Synthetic database ready')
await new Promise((resolve) => {
  process.once('SIGTERM', resolve)
  process.once('SIGINT', resolve)
})
await pg.stop()
NODE
pids+=("$!")

node --input-type=module <<'NODE'
import { Client } from 'pg'
import { setTimeout } from 'node:timers/promises'
for (let attempt = 0; attempt < 60; attempt++) {
  const client = new Client({
    host: '127.0.0.1',
    port: Number(process.env.CHICKENFIT_PREVIEW_PG_PORT),
    user: 'postgres',
    password: process.env.CHICKENFIT_PREVIEW_PG_PASSWORD,
    connectionTimeoutMillis: 1000,
  })
  try {
    await client.connect()
    await client.end()
    process.exit(0)
  } catch {
    await client.end().catch(() => {})
    await setTimeout(500)
  }
}
throw new Error('Synthetic database did not start')
NODE

node scripts/local-preview.mjs --demo-sales &
app_pid=$!
pids+=("$app_pid")
for attempt in $(seq 1 100); do
  if curl --fail --silent http://127.0.0.1:3159/pos -o /dev/null; then break; fi
  kill -0 "$app_pid"
  sleep 1
done
curl --fail --silent http://127.0.0.1:3159/pos -o /dev/null
node scripts/share-local-preview.mjs &
pids+=("$!")
wait -n "${pids[@]}"
