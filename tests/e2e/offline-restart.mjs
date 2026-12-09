import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(base.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(base.hostname), 'Use the isolated test preview')
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const pendingOrder = (page) => page.evaluate(() => new Promise((resolve, reject) => {
  const open = indexedDB.open('cf2')
  open.onerror = () => reject(open.error)
  open.onsuccess = () => {
    const db = open.result
    const read = db.transaction('outbox', 'readonly').objectStore('outbox').getAll()
    read.onerror = () => reject(read.error)
    read.onsuccess = () => resolve(read.result.find((entry) => entry.kind === 'order.upsert')?.entityId ?? null)
    db.close()
  }
}))
try {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  const page = await context.newPage()
  page.setDefaultTimeout(7_000)
  await page.goto(new URL('/pos', base).href)
  await page.getByText('Тестовая версия', { exact: true }).waitFor()
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  const till = page.getByRole('navigation', { name: 'Разделы' })
  await till.waitFor()
  await page.waitForFunction(() => document.documentElement.dataset.posOffline === 'ready', undefined, { timeout: 10_000 })
  const cached = await page.evaluate(async () => (await (await caches.open('chickenfit-pos-shell-v1')).keys()).map((request) => request.url))
  assert.ok(cached.some((url) => url.endsWith('/pos')))
  assert.ok(cached.every((url) => url === new URL('/pos', base).href || new URL(url).pathname.startsWith('/_next/static/')))
  await page.getByTitle('Синхронизировано', { exact: true }).waitFor()
  const pullUrl = '**/rest/v1/rpc/pos_pull'
  const failPull = (route) => route.fulfill({ status: 503, json: { message: 'Fixture connection failure' } })
  await page.route(pullUrl, failPull)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.getByTitle('Сервер недоступен', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => navigator.onLine), true)
  await page.unroute(pullUrl, failPull)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.getByTitle('Синхронизировано', { exact: true }).waitFor()
  const vacantTable = page.getByRole('button', { name: /^Стол \d+, свободен$/ }).first()
  const table = (await vacantTable.getAttribute('aria-label')).split(',')[0]

  await context.setOffline(true)
  const offlineAction = 'Подключите интернет. Сохранённые операции ждут отправки.'
  await page.getByText(offlineAction, { exact: true }).waitFor()
  await vacantTable.click()
  await page.getByRole('textbox', { name: 'Поиск блюда' }).fill('Борщ домашний')
  await page.getByRole('button', { name: /^Борщ домашний,/ }).click()
  await page.getByRole('button', { name: 'Отправить на кухню', exact: true }).click()
  await page.getByRole('button', { name: RegExp(`^${table}, занят,`) }).waitFor()
  const queued = await pendingOrder(page)
  assert.ok(queued, 'The till must have persisted its offline mutation before power loss')
  await page.close()
  const restarted = await context.newPage()
  await restarted.goto(new URL('/pos', base).href, { timeout: 7_000 })
  await restarted.getByRole('navigation', { name: 'Разделы' }).waitFor({ timeout: 7_000 })
  // Chromium can report a live interface in a newly created page while blocking all requests.
  const interfaceOnline = await restarted.evaluate(() => navigator.onLine)
  const offlineWarning = restarted.getByText(interfaceOnline
    ? 'Оставьте кассу открытой и проверьте связь. Операции остаются на устройстве.'
    : offlineAction, { exact: true })
  await offlineWarning.waitFor({ timeout: 12_000 })
  await restarted.getByRole('button', { name: RegExp(`^${table}, занят,`) }).waitFor()
  assert.equal(await pendingOrder(restarted), queued)
  await restarted.getByRole('button', { name: 'Меню', exact: true }).click()
  await restarted.getByRole('button', { name: 'Добавить блюдо', exact: true }).waitFor()
  const committed = restarted.waitForResponse((response) => response.ok()
    && response.url().endsWith('/rest/v1/rpc/pos_apply_mutation')
    && response.request().postDataJSON()?.p_payload?.id === queued, { timeout: 22_000 })
  await context.setOffline(false)
  assert.equal((await (await committed).json()).result.id, queued)
  await restarted.getByTitle('Синхронизировано', { exact: true }).waitFor({ timeout: 22_000 })
  await offlineWarning.waitFor({ state: 'hidden' })
  assert.equal(await pendingOrder(restarted), null)
  console.log('PASS: offline restart retains a sent order and its exact queue ID, then resumes synchronization')
} finally {
  await browser.close()
}
