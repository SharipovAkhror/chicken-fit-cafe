import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const server = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(['127.0.0.1', 'localhost'].includes(server.hostname), 'Use the local test database')
const base = server.origin
const mutationUrl = `${base}/rest/v1/rpc/pos_apply_mutation`
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const run = Date.now()
const categories = ['Осень', 'Зима'].map((season) => ({
  title: `Праздничные блюда для компании ${season} ${run}`,
  dish: `Тестовое блюдо ${season} ${run}`,
}))

async function openMenu() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  const page = await context.newPage()
  await page.goto(`${base}/pos`)
  await loginMenu(page)
  return page
}

async function loginMenu(page) {
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  await page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Меню', exact: true }).click()
}

const isMenuSave = (request, dish) => request.url() === mutationUrl && request.method() === 'POST' &&
  request.postDataJSON()?.p_kind === 'menu.upsert' && request.postDataJSON()?.p_payload?.nameRu === dish

async function fillNewCategory(page, { dish, title }) {
  await page.getByRole('button', { name: 'Добавить блюдо' }).click()
  const form = page.getByRole('dialog', { name: 'Новое блюдо' })
  await form.getByRole('textbox', { name: 'Название *', exact: true }).fill(dish)
  await form.getByLabel('Категория *').selectOption('__new')
  await form.getByLabel('Название новой категории').fill(title)
  await form.getByLabel('Цена, сум *').fill('18000')
  return form
}

async function submitNewCategory(page, draft) {
  const form = await fillNewCategory(page, draft)
  await form.getByRole('button', { name: 'Сохранить', exact: true }).click()
  return form
}

function waitForSave(page, dish) {
  return page.waitForResponse((response) => response.ok() && isMenuSave(response.request(), dish))
}

async function saveNewCategory(page, draft) {
  const synced = waitForSave(page, draft.dish)
  const form = await submitNewCategory(page, draft)
  await form.waitFor({ state: 'hidden' })
  return synced
}

try {
  const till = await openMenu()
  const offlineTill = await openMenu()
  await offlineTill.getByTitle('Синхронизировано', { exact: true }).waitFor()
  await offlineTill.context().setOffline(true)
  const sameTitle = { title: ` ${categories[0].title.toUpperCase().replaceAll(' ', '  ')} `, dish: `Блюдо второй кассы ${run}` }
  const offlineForm = await submitNewCategory(offlineTill, sameTitle)
  await offlineForm.getByRole('status').filter({ hasText: 'Ожидает подтверждения' }).waitFor()
  await offlineForm.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await offlineTill.getByRole('button', { name: /^Выйти \(/ }).click()
  await offlineTill.getByLabel('PIN сотрудника').waitFor()
  let initialRequest
  await till.route(mutationUrl, async (route) => {
    if (initialRequest || !isMenuSave(route.request(), categories[0].dish)) return route.continue()
    const saved = await route.fetch()
    assert.ok(saved.ok(), 'PostgreSQL must apply the first write')
    assert.equal((await saved.json()).duplicate, false)
    initialRequest = route.request().postDataJSON()
    await route.fulfill({ status: 503, json: { message: 'Fixture: lost category response' } })
  })
  const retryResponse = await saveNewCategory(till, categories[0])
  assert.equal((await retryResponse.json()).duplicate, true, 'Retry must be deduplicated on the server')
  const retry = retryResponse.request().postDataJSON()
  assert.equal(retry.p_mutation_id, initialRequest.p_mutation_id)
  assert.equal(retry.p_payload.categoryId, initialRequest.p_payload.categoryId)
  assert.equal(retry.p_payload.id, initialRequest.p_payload.id)

  const secondResponse = await saveNewCategory(till, categories[1])
  const second = secondResponse.request().postDataJSON()
  assert.notEqual(second.p_payload.categoryId, retry.p_payload.categoryId, 'Distinct titles sharing a 24-character slug must get distinct IDs')

  const onlineAgain = waitForSave(offlineTill, sameTitle.dish)
  await offlineTill.context().setOffline(false)
  await loginMenu(offlineTill)
  const offlineSaved = (await onlineAgain).request().postDataJSON().p_payload
  assert.equal(offlineSaved.categoryId, retry.p_payload.categoryId, 'Two independent drafts of the same normalized title must coalesce')

  const existing = await saveNewCategory(till, { title: ' ПЕРВЫЕ   БЛЮДА ', dish: `Блюдо старой категории ${run}` })
  assert.equal(existing.request().postDataJSON().p_payload.categoryId, 'soups', 'The known text ID must be reused')

  const other = await openMenu()
  for (const { title, dish } of categories) {
    await other.getByRole('tab', { name: title, exact: true }).click()
    await other.getByRole('button', { name: `Изменить ${dish}`, exact: true }).click()
    const dialog = other.getByRole('dialog', { name: 'Изменить блюдо' })
    const selected = dialog.getByLabel('Категория *').locator('option:checked')
    assert.equal(await selected.textContent(), title)
    assert.equal(await selected.getAttribute('value'), (dish === categories[0].dish ? retry : second).p_payload.categoryId)
    await dialog.getByRole('button', { name: 'Закрыть', exact: true }).click()
  }

  const duplicateDish = 'Борщ домашний'
  await other.getByRole('tab', { name: 'Первые блюда', exact: true }).click()
  await other.getByRole('button', { name: `Изменить ${duplicateDish}`, exact: true }).waitFor()
  await other.context().setOffline(true)
  const duplicateForm = await fillNewCategory(other, { title: ' ПЕРВЫЕ   БЛЮДА ', dish: duplicateDish })
  await duplicateForm.getByRole('button', { name: 'Сохранить', exact: true }).click()
  await duplicateForm.getByRole('alert').filter({ hasText: 'Такое блюдо уже есть в этой категории' }).waitFor({ timeout: 4000 })
  const queued = await other.evaluate((name) => new Promise((resolve, reject) => {
    const open = indexedDB.open('cf2')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const transaction = db.transaction('outbox', 'readonly')
      const read = transaction.objectStore('outbox').getAll()
      transaction.oncomplete = () => db.close()
      read.onerror = () => reject(read.error)
      read.onsuccess = () => resolve(read.result.some((row) => row.kind === 'menu.upsert' && row.payload.nameRu === name))
    }
  }), duplicateDish)
  assert.equal(queued, false, 'A duplicate dish must not reach the outbox')
  console.log('PASS: distinct long titles, same category after offline logout and login, existing IDs, duplicate guard and deduplicated retry')
} finally {
  await browser.close()
}
