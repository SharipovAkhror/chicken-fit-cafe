import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { production: { type: 'boolean' }, isolated: { type: 'boolean' } } })
if (values.production && values.isolated) throw new Error('Выберите одно окружение.')

const results = []
async function check(service, probe) {
  try {
    results.push({ service, status: 'ok', detail: await probe() })
  } catch (error) {
    results.push({ service, status: 'blocked', detail: error.message })
  }
}

function cli(command, args) {
  // Arguments are fixed below. Suppress CLI chatter and any authentication material.
  const options = { encoding: 'utf8', timeout: 20_000, windowsHide: true }
  const result = process.platform === 'win32'
    ? spawnSync([command, ...args].join(' '), { ...options, shell: true })
    : spawnSync(command, args, options)
  if (result.error?.code === 'ETIMEDOUT') throw new Error(`${command}: истекло время проверки.`)
  if (result.status !== 0) throw new Error(`${command}: проверьте установку CLI, вход и права на проект.`)
  return result.stdout
}

async function http(url, options) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'error', ...options })
    .catch(() => { throw new Error(`Нет ответа от ${new URL(url).origin}. См. docs/setup.md.`) })
  if (!response.ok) throw new Error(`HTTP ${response.status} от ${new URL(url).origin}.`)
  return response
}

if (values.production) {
  await check('Vercel project', () => {
    const project = cli('vercel', ['project', 'inspect', 'chicken-fit-cafe', '--scope', 'akhrors-projects-fc8c3afa', '--json'])
    if (JSON.parse(project).id !== 'prj_TWBQgZ4iXmABwJF3nQIVCSKjdZT7') throw new Error('CLI вернул другой проект или неустановленный ID.')
    return 'Подтверждён доступ на чтение проекта chicken-fit-cafe.'
  })
  await check('Supabase production read', () => {
    const query = 'select count(*)::int as menu_rows from public.menu_items'
    const sqlArgument = process.platform === 'win32' ? `"${query}"` : query
    const probe = cli('supabase', ['db', 'query', '--remote=ikvontqurgzopdmsdmla', '--read-only', '--output', 'json', sqlArgument])
    let count
    try { count = JSON.parse(probe).rows[0].menu_rows }
    catch { throw new Error('CLI вернул неожиданный формат. Проверьте supabase db query --help.') }
    if (!Number.isSafeInteger(count) || count < 0) throw new Error('Чтение каталога не подтверждено.')
    return `Подтверждено чтение внутреннего каталога, строк: ${count}.`
  })
} else {
  const origin = `http://127.0.0.1:${values.isolated ? 3110 : 3100}`
  await check('Local POS', async () => {
    await http(origin + '/pos')
    return origin + '/pos'
  })
  await check('Local database read', async () => {
    const response = await http(origin + '/rest/v1/rpc/public_menu', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })
    const data = await response.json()
    if (!Array.isArray(data.items) || !data.items.length) throw new Error('RPC не вернул товары из тестовой базы.')
    return `Подтверждено чтение тестового каталога, строк: ${data.items.length}.`
  })
}

const ok = results.every((result) => result.status === 'ok')
console.log(JSON.stringify({ environment: values.production ? 'production' : values.isolated ? 'isolated' : 'local', ok, checks: results }, null, 2))
if (!ok) process.exitCode = 1
