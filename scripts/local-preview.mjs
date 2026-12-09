import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdir, readFile, readdir, writeFile, unlink } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client, Pool } from 'pg'

const root = fileURLToPath(new URL('../', import.meta.url))
const host = '127.0.0.1'
const demoSales = process.argv.includes('--demo-sales')
const isolated = process.argv.includes('--isolated') || demoSales
const uiPort = demoSales ? 3159 : isolated ? 3110 : 3100
const rpcPort = uiPort + 1
const ui = `http://${host}:${uiPort}`
const rpcOrigin = `http://${host}:${rpcPort}`
const database = demoSales ? 'cf_preview_demo_sales' : isolated ? 'cf_preview_isolated' : 'cf_preview'
const home = join(process.env.LOCALAPPDATA ?? join(homedir(), '.local', 'share'), 'ChickenFitPreview')
const externalPassword = process.env.CHICKENFIT_PREVIEW_PG_PASSWORD
const port = Number(process.env.CHICKENFIT_PREVIEW_PG_PORT ?? 55432)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Некорректный порт локального PostgreSQL.')
if (process.env.CHICKENFIT_PREVIEW_PG_PORT && !externalPassword) throw new Error('Укажите CHICKENFIT_PREVIEW_PG_PASSWORD для выбранного локального PostgreSQL.')
const password = externalPassword ?? (await readFile(join(home, 'postgres-password.txt'), 'utf8').catch(() => {
  throw new Error('Локальный PostgreSQL ещё не настроен. См. docs/setup.md.')
})).trim()
const connection = { host, port, user: 'postgres', password, connectionTimeoutMillis: 2000 }
const photoProfile = demoSales ? 'photos-demo-sales' : isolated ? 'photos-isolated' : 'photos'
const photoDir = join(home, port === 55432 ? photoProfile : `${photoProfile}-${port}`)
await mkdir(photoDir, { recursive: true })

let setup = new Client({ ...connection, database: 'postgres' })
try {
  await setup.connect()
} catch (error) {
  if (externalPassword || process.platform !== 'win32') {
    throw new Error(`PostgreSQL недоступен на ${host}:${port}. Проверьте запуск контейнера и пароль по docs/setup.md.`, { cause: error })
  }
  const ctl = spawnSync(join(home, 'pgsql', 'bin', 'pg_ctl.exe'),
    ['start', '-D', join(home, 'pgdata'), '-l', join(home, 'postgres.log'), '-o', '-h 127.0.0.1 -p 55432', '-w'],
    { windowsHide: true, stdio: 'ignore', timeout: 15_000 })
  if (ctl.status !== 0) throw new Error('Не удалось запустить локальный PostgreSQL.', { cause: ctl.error })
  setup = new Client({ ...connection, database: 'postgres' })
  await setup.connect()
}
if (!(await setup.query('select 1 from pg_database where datname = $1', [database])).rowCount) {
  await setup.query(`create database ${database} template template0 locale_provider icu icu_locale 'ru-RU'`)
}
await setup.end()

const pool = new Pool({ ...connection, database, max: 5 })
const init = await pool.connect()
try {
  await init.query('create schema if not exists local_preview')
  await init.query('create table if not exists local_preview.applied (file text primary key)')
  const walk = (path) => readFile(join(root, 'supabase', path), 'utf8')
  const migrations = (await readdir(join(root, 'supabase', 'migrations'))).filter((f) => f.endsWith('.sql')).sort()
  for (const file of ['tests/00_local_supabase_stub.sql', 'tests/01_prod_state_fixture.sql', ...migrations.map((f) => `migrations/${f}`)]) {
    if ((await init.query('select 1 from local_preview.applied where file=$1', [file])).rowCount) continue
    await init.query('begin')
    await init.query(await walk(file))
    await init.query('insert into local_preview.applied values ($1)', [file])
    await init.query('commit')
  }
  if (!(await init.query("select 1 from local_preview.applied where file='preview-catalog-v1'")).rowCount) {
    const menu = JSON.parse(await readFile(join(root, 'content', 'menu.json'), 'utf8'))
    await init.query('begin')
    for (const [sort, category] of menu.categories.entries()) {
      await init.query(`insert into public.categories(id,title_ru,title_uz,title_en,sort_order)
        values ($1,$2,$3,$4,$5) on conflict (id) do update set title_ru=excluded.title_ru, sort_order=excluded.sort_order`,
      [category.id, category.title.ru, category.title.uz, category.title.en, sort])
      for (const [index, item] of category.items.entries()) {
        await init.query(`insert into public.menu_items(id,category_id,name_ru,name_uz,name_en,price,available,image_url,weight,kcal,sort_order)
          values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) on conflict (id) do update set name_ru=excluded.name_ru, price=excluded.price`,
        [item.id, category.id, item.name.ru, item.name.uz, item.name.en, item.price, item.available !== false,
          item.image || '', item.weight, item.kcal, index])
      }
    }
    await init.query("insert into local_preview.applied values ('preview-catalog-v1')")
    await init.query('commit')
  }
  if (demoSales) {
    await init.query('begin')
    await init.query(await readFile(join(root, 'scripts', 'demo-sales.sql'), 'utf8'))
    await init.query('commit')
  }
} catch (error) {
  await init.query('rollback')
  throw error
} finally {
  init.release()
}

const signatures = {
  pos_login: ['p_pin', 'p_device_id'],
  pos_logout: ['p_token'],
  pos_pull: ['p_token', 'p_since'],
  pos_apply_mutation: ['p_token', 'p_mutation_id', 'p_kind', 'p_payload'],
  pos_delivery_accept: ['p_token', 'p_order_id', 'p_order_version'],
  pos_set_device_label: ['p_token', 'p_label'],
  pos_admin_staff: ['p_token'],
  pos_admin_set_pin: ['p_token', 'p_staff_id', 'p_new_pin'],
  pos_admin_logout_everywhere: ['p_token', 'p_staff_id'],
  pos_reopen_order: ['p_token', 'p_order_id', 'p_reason'],
  pos_refund_reopened_order: ['p_token', 'p_order_id', 'p_reopened_at', 'p_reason'],
  pos_photo_ticket: ['p_token', 'p_ext'],
  pos_photo_release: ['p_token', 'p_url'],
  pos_roll_shift: ['p_token'],
  pos_reconcile_shift: ['p_token', 'p_shift_id', 'p_initial_cash', 'p_counted_cash', 'p_notes'],
  pos_debts: ['p_token'],
  pos_debt_history: ['p_token', 'p_debt_id'],
  pos_debt_apply: ['p_token', 'p_entry_id', 'p_debt_id', 'p_kind', 'p_amount', 'p_name', 'p_phone'],
  report_shift: ['p_token', 'p_shift_id'],
  report_sales: ['p_token', 'p_from', 'p_to'],
  report_service_patterns: ['p_token', 'p_from', 'p_to'],
  rescue_store_snapshot: ['p_snapshot'],
  rescue_save_report: ['p_token', 'p_sha256', 'p_report'],
  rescue_verify: ['p_token'],
    rescue_verify_receipts: ['p_token', 'p_receipts'],
  public_menu: [],
}

async function asAnon(sql, values) {
  const client = await pool.connect()
  try {
    await client.query('begin')
    await client.query('set local role anon')
    const result = await client.query(sql, values)
    await client.query('commit')
    return result.rows
  } catch (error) {
    await client.query('rollback')
    throw error
  } finally { client.release() }
}

async function body(req, limit) {
  const chunks = []
  let bytes = 0
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) throw new Error('request_too_large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(value))
}

const asset = /^items\/[0-9a-f-]{36}(-t)?\.(webp|jpg)$/
const server = createServer(async (req, res) => {
  const origin = req.headers.origin
  if (req.headers.host !== `${host}:${rpcPort}` || (origin && origin !== ui && origin !== `http://localhost:${uiPort}`)) {
    return send(res, 403, { message: 'preview_origin' })
  }
  if (origin) res.setHeader('Access-Control-Allow-Origin', origin)
  res.setHeader('Vary', 'Origin')
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Access-Control-Allow-Headers', 'authorization, apikey, content-type, x-client-info, x-upsert, cache-control')
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS')
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end() }
  const path = new URL(req.url ?? '/', rpcOrigin).pathname
  try {
    const fn = path.match(/^\/rest\/v1\/rpc\/([a-z_]+)$/)?.[1]
    if (req.method === 'POST' && fn && Object.hasOwn(signatures, fn)) {
      const payload = JSON.parse((await body(req, 8_388_608)).toString() || '{}')
      const params = signatures[fn].map((key) => payload[key] ?? null)
      const binds = params.map((_, index) => `$${index + 1}`).join(', ')
      const rows = await asAnon(`select public.${fn}(${binds}) as result`, params)
      return send(res, 200, rows[0]?.result ?? null)
    }
    const photo = path.match(/^\/storage\/v1\/object\/(public\/)?menu-photos\/(items\/.+)$/)
    if (photo && asset.test(photo[2])) {
      const name = photo[2]
      const file = join(photoDir, name.split('/')[1])
      if (req.method === 'GET' && photo[1]) {
        const image = await readFile(file)
        res.writeHead(200, { 'Content-Type': name.endsWith('.jpg') ? 'image/jpeg' : 'image/webp' })
        return res.end(image)
      }
      if (req.method === 'POST' && !photo[1]) {
        const upload = await body(req, 540_672)
        const object = req.headers['content-type']?.includes('multipart/form-data')
          ? Buffer.from(await (await new Response(upload, { headers: { 'Content-Type': req.headers['content-type'] } }).formData()).get('').arrayBuffer())
          : upload
        if (object.byteLength > 524_288) return send(res, 413, { message: 'request_too_large' })
        await asAnon("insert into storage.objects(bucket_id,name) values ('menu-photos',$1)", [name])
        await writeFile(file, object)
        return send(res, 200, { Key: `menu-photos/${name}` })
      }
    }
    if (path === '/storage/v1/object/menu-photos' && req.method === 'DELETE') {
      const { prefixes } = JSON.parse((await body(req, 8192)).toString())
      const rows = await asAnon("delete from storage.objects where bucket_id='menu-photos' and name=any($1::text[]) returning name",
        [Array.isArray(prefixes) ? prefixes.filter((name) => typeof name === 'string' && asset.test(name)) : []])
      await Promise.all(rows.map(({ name }) => unlink(join(photoDir, name.split('/')[1])).catch(() => {})))
      return send(res, 200, rows)
    }
    return send(res, 404, { message: 'preview_not_found' })
  } catch (error) {
    return send(res, ['42501', 'P0001'].includes(error.code) ? 403 : error.code === 'ENOENT' ? 404 : 400,
      { code: error.code, message: error.message })
  }
})

await new Promise((resolve, reject) => server.listen(rpcPort, host, resolve).once('error', reject))
const nextCli = join(root, 'node_modules', 'next', 'dist', 'bin', 'next')
const archiveRevision = process.env.CHICKENFIT_PREVIEW_REVISION
if (archiveRevision && !/^[a-f0-9]{40}$/.test(archiveRevision)) throw new Error('Preview revision must be the full archived commit SHA.')
const revision = archiveRevision?.slice(0, 7) ?? spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', windowsHide: true }).stdout?.trim()
const childOptions = { cwd: root, stdio: 'inherit', windowsHide: true, env: {
  ...process.env, CHICKENFIT_LOCAL_PREVIEW: '1', NEXT_PUBLIC_CHICKENFIT_LOCAL_PREVIEW: '1', NEXT_TELEMETRY_DISABLED: '1',
  CHICKENFIT_PREVIEW_RPC_PORT: String(rpcPort),
  CHICKENFIT_PREVIEW_ISOLATED: isolated ? '1' : '0',
  CHICKENFIT_PREVIEW_DEMO_SALES: demoSales ? '1' : '0',
  NEXT_PUBLIC_CHICKENFIT_PREVIEW_REVISION: revision || '',
  NEXT_PUBLIC_SUPABASE_URL: rpcOrigin, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_local_preview',
} }
const build = spawn(process.execPath, [nextCli, 'build'], childOptions)
const built = await new Promise((resolve) => build.once('exit', resolve).once('error', () => resolve(1)))
if (built !== 0) {
  server.close()
  await pool.end()
  process.exit(built ?? 1)
}
const next = spawn(process.execPath, [nextCli, 'start', '--hostname', host, '-p', String(uiPort)], childOptions)
console.log(`Касса: ${ui}/pos · Кухня: ${ui}/kds`)
let closing
function cleanup() {
  if (closing) return closing
  server.close()
  closing = pool.end().catch((error) => {
    console.error('Ошибка при остановке локального PostgreSQL:', error.message)
    process.exitCode = 1
  })
  return closing
}
const stop = () => { next.kill(); void cleanup() }
process.once('SIGINT', stop)
process.once('SIGTERM', stop)
next.once('error', (error) => {
  console.error('Не удалось запустить локальную кассу:', error.message)
  process.exitCode = 1
  void cleanup()
})
next.once('exit', (code) => {
  if (code) process.exitCode = code
  void cleanup()
})
