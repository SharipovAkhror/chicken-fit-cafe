import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const origin = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname), 'Use the local synthetic preview')
const base = origin.origin
const rpc = (name) => `${base}/rest/v1/rpc/${name}`
const dish = `Проверка миниатюры ${Date.now()}`
const upload = `${base}/storage/v1/object/menu-photos/**`
const source = fileURLToPath(new URL('../../public/menu/belyashi.jpg', import.meta.url))
const browser = await chromium.launch({ executablePath: process.env.CHROME })

function section(page, name) {
  return page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name, exact: true })
}

async function login() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  const page = await context.newPage()
  page.setDefaultTimeout(5000)
  await page.goto(`${base}/pos`)
  await page.getByText('Тестовая версия', { exact: true }).waitFor()
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  return page
}

async function assertLoaded(page, locator, original) {
  const image = locator.locator('img')
  await image.scrollIntoViewIfNeeded()
  const handle = await image.elementHandle()
  await page.waitForFunction(({ node, url }) => node.getAttribute('src') === url && node.naturalWidth > 0,
    { node: handle, url: original })
  await handle.dispose()
}

try {
  const till = await login()
  await section(till, 'Меню').click()
  await till.getByRole('button', { name: 'Добавить блюдо' }).click()
  const create = till.getByRole('dialog', { name: 'Новое блюдо' })
  await create.getByRole('textbox', { name: 'Название *', exact: true }).fill(dish)
  await create.getByLabel('Категория *').selectOption('soups')
  await create.getByLabel('Цена, сум *').fill('18000')
  await create.getByTestId('photo-input').setInputFiles(source)
  await create.getByText(/Готово к загрузке/).waitFor()

  let rejectedThumbnails = 0
  await till.route(upload, (route) => {
    if (route.request().method() !== 'POST' || !/-t\.(webp|jpg)$/.test(route.request().url())) return route.continue()
    rejectedThumbnails++
    return route.fulfill({ status: 503, json: { message: 'Fixture: thumbnail unavailable' } })
  })
  const saved = till.waitForResponse((response) => {
    const req = response.request()
    if (response.url() !== rpc('pos_apply_mutation') || req.method() !== 'POST') return false
    const body = req.postDataJSON()
    return body?.p_kind === 'menu.upsert' && body.p_payload?.nameRu === dish
  })
  await create.getByRole('button', { name: 'Сохранить', exact: true }).click()
  const response = await saved
  assert.ok(response.ok())
  assert.equal(rejectedThumbnails, 1)
  const original = response.request().postDataJSON().p_payload.imageUrl
  assert.match(original, /^\/storage\/v1\/object\/public\/menu-photos\/items\//)
  const thumbnail = original.replace(/\.(webp|jpg)$/, '-t.$1')
  assert.notEqual(thumbnail, original)
  assert.equal((await till.request.get(`${base}${original}`)).status(), 200)
  assert.equal((await till.request.get(`${base}${thumbnail}`)).status(), 404)

  const observer = await login()
  await section(observer, 'Меню').click()
  const row = observer.getByRole('button', { name: `Изменить ${dish}`, exact: true })
  await assertLoaded(observer, row, original)
  await row.click()
  const editor = observer.getByRole('dialog', { name: 'Изменить блюдо' })
  await assertLoaded(observer, editor.locator('.photo-box'), original)
  await editor.getByRole('button', { name: 'Закрыть', exact: true }).click()

  await section(observer, 'Столы').click()
  await observer.getByRole('button', { name: 'С собой', exact: true }).click()
  await observer.getByRole('textbox', { name: 'Поиск блюда' }).fill(dish)
  await assertLoaded(observer, observer.locator('.pcard', { hasText: dish }), original)

  const unavailable = await login()
  const requests = []
  await unavailable.route((url) => url.pathname === original || url.pathname === thumbnail, (route) => {
    requests.push(new URL(route.request().url()).pathname)
    return route.fulfill({ status: 404, body: 'Fixture: unavailable' })
  })
  await section(unavailable, 'Меню').click()
  const unavailableRow = unavailable.getByRole('button', { name: `Изменить ${dish}`, exact: true })
  await unavailableRow.scrollIntoViewIfNeeded()
  await unavailableRow.locator('.mrow-ph').waitFor()
  assert.equal(await unavailableRow.locator('img').count(), 0)
  assert.deepEqual(requests, [thumbnail, original])

  console.log('PASS original saved with thumbnail 503, three POS surfaces render it, both failures stop after two requests')
} finally {
  await browser.close()
}
