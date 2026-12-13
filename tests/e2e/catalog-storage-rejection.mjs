import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'

const origin = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(origin.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(origin.hostname), 'Use the local synthetic preview')
const base = origin.origin
const rpc = (name) => `${base}/rest/v1/rpc/${name}`
const mutation = rpc('pos_apply_mutation')
const prefix = '/storage/v1/object/menu-photos/'
const publicPrefix = '/storage/v1/object/public/menu-photos/'
const run = Date.now()
const dish = `Фото блюда ${run}`
const duplicateName = `Занятое название ${run}`
const renamed = `Проверенное фото ${run}`
const initialImage = fileURLToPath(new URL('../../public/menu/belyashi.jpg', import.meta.url))
const replacement = fileURLToPath(new URL('../../public/menu/somsa.jpg', import.meta.url))
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const faults = []
const check = (description, actual, expected) => {
  if (actual !== expected) faults.push(`${description}: expected ${expected}, received ${actual}`)
}

async function openMenu() {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  const page = await context.newPage()
  page.setDefaultTimeout(8000)
  await page.goto(`${base}/pos`)
  await page.getByText('Тестовая версия', { exact: true }).waitFor()
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  await page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Меню', exact: true }).click()
  await page.getByRole('button', { name: 'Добавить блюдо', exact: true }).waitFor()
  return page
}

const editDish = (page, name) => page.getByRole('button', { name: `Изменить ${name}`, exact: true })
const nameField = (form) => form.getByRole('textbox', { name: 'Название *', exact: true })
const save = (form) => form.getByRole('button', { name: 'Сохранить', exact: true }).click()
const edit = async (page, name) => {
  await editDish(page, name).click()
  return page.getByRole('dialog', { name: 'Изменить блюдо' })
}
const pick = async (form, image) => {
  await form.getByTestId('photo-input').setInputFiles(image)
  await form.getByText(/Готово к загрузке/).waitFor()
}
const saveResponse = (page, name) => page.waitForResponse((response) => {
  const request = response.request()
  return request.url() === mutation && request.method() === 'POST' &&
    request.postDataJSON()?.p_kind === 'menu.upsert' && request.postDataJSON()?.p_payload?.nameRu === name
})
const storedPhoto = (response) => response.request().postDataJSON().p_payload.imageUrl
const photoStatus = async (page, url) => (await page.request.get(new URL(url, base).href, { maxRedirects: 0 })).status()

async function newDish(page, name, image) {
  await page.getByRole('button', { name: 'Добавить блюдо', exact: true }).click()
  const form = page.getByRole('dialog', { name: 'Новое блюдо' })
  await nameField(form).fill(name)
  await form.getByLabel('Категория *').selectOption('soups')
  await form.getByLabel('Цена, сум *').fill('18000')
  if (image) await pick(form, image)
  const response = saveResponse(page, name)
  await save(form)
  const saved = await response
  assert.ok(saved.ok(), 'PostgreSQL must accept the seeded dish')
  await form.waitFor({ state: 'hidden' })
  return saved
}

async function assertCatalogPhoto(page, name, url) {
  const response = await page.request.post(rpc('public_menu'), { data: {}, maxRedirects: 0 })
  assert.ok(response.ok())
  const matches = (await response.json()).items.filter((row) => row.name_ru === name)
  assert.equal(matches.length, 1, `PostgreSQL public menu has one ${name}`)
  const [item] = matches
  assert.equal(item.image_url, url)
  return item
}

const pull = async (page) => {
  const changed = page.waitForResponse((response) => response.ok() && response.url() === rpc('pos_pull'))
  await page.reload()
  await page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Меню', exact: true }).click()
  await changed
}

try {
  const till = await openMenu()
  const observer = await openMenu()
  const initial = storedPhoto(await newDish(till, dish, initialImage))
  assert.ok(initial.startsWith(publicPrefix))
  assert.equal(await photoStatus(observer, initial), 200)
  const originalItem = await assertCatalogPhoto(observer, dish, initial)
  await pull(observer)

  const uploadRoute = `${base}${prefix}**`
  let thumbnailFailure = false
  await till.route(uploadRoute, (route) => {
    if (route.request().method() !== 'POST' || !/-t\.(webp|jpg)$/.test(route.request().url())) return route.continue()
    thumbnailFailure = true
    return route.fulfill({ status: 503, json: { message: 'Fixture: thumbnail unavailable' } })
  })
  let form = await edit(till, dish)
  await pick(form, replacement)
  const partialSave = saveResponse(till, dish)
  await save(form)
  const partial = await partialSave
  assert.ok(partial.ok())
  const original = storedPhoto(partial)
  assert.notEqual(original, initial)
  assert.ok(thumbnailFailure, 'The real original upload reached Storage and the thumbnail request failed')
  await form.waitFor({ state: 'hidden' })
  await till.unroute(uploadRoute)
  await assertCatalogPhoto(observer, dish, original)
  assert.equal(await photoStatus(observer, original), 200)
  assert.equal(await photoStatus(observer, original.replace(/\.(webp|jpg)$/, '-t.$1')), 404)
  await pull(observer)
  const catalogImage = editDish(observer, dish).locator('img')
  await catalogImage.waitFor()
  await catalogImage.scrollIntoViewIfNeeded()
  const imageLoaded = await observer.waitForFunction(({ name, url }) => {
    const img = Array.from(document.querySelectorAll('button.mrow-main')).find((btn) => btn.getAttribute('aria-label') === name)?.querySelector('img')
    return img?.getAttribute('src') === url && img.naturalWidth > 0
  }, { name: `Изменить ${dish}`, url: original }, { timeout: 3000 }).then(() => true, () => false)
  check('Second till renders original when its thumbnail is missing', imageLoaded, true)
  const observedForm = await edit(observer, dish)
  const formImage = observedForm.locator('img[alt="Фото блюда"]')
  const originalInEditor = await formImage.evaluate((img) => new URL(img.src).pathname)
  check('Second till editor shows original when its thumbnail is missing', originalInEditor, original)
  await observedForm.getByRole('button', { name: 'Закрыть', exact: true }).click()

  await till.route(uploadRoute, (route) => route.request().method() === 'POST'
    ? route.fulfill({ status: 503, json: { message: 'Fixture: original unavailable' } })
    : route.continue())
  form = await edit(till, dish)
  await pick(form, initialImage)
  await save(form)
  await form.getByRole('alert').filter({ hasText: 'original unavailable' }).waitFor()
  await assertCatalogPhoto(observer, dish, original)
  assert.equal(await photoStatus(observer, original), 200)
  await form.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await form.waitFor({ state: 'hidden' })
  await till.unroute(uploadRoute)

  // Freeze only this till's catalog pull. The other context creates a duplicate in the same PostgreSQL database.
  await till.route(rpc('pos_pull'), (route) => route.abort())
  form = await edit(till, dish)
  await nameField(form).fill(duplicateName)
  await pick(form, initialImage)
  await newDish(observer, duplicateName)
  let releases = 0
  await till.route(rpc('pos_photo_release'), (route) => { releases++; return route.continue() })
  const failedSave = saveResponse(till, duplicateName)
  await save(form)
  const rejected = await failedSave
  assert.equal(rejected.ok(), false, 'A real catalog conflict must reach PostgreSQL')
  assert.equal((await rejected.json()).code, '23505')
  const candidate = storedPhoto(rejected)
  assert.equal(await photoStatus(observer, candidate), 200)
  await assertCatalogPhoto(observer, dish, original)
  assert.equal(await photoStatus(observer, original), 200)
  const retained = await form.getByRole('alert').filter({ hasText: /Такое блюдо уже есть|duplicate_name/ })
    .waitFor({ timeout: 3000 }).then(() => true, () => false)
  check('Server rejection remains actionable inside the editor', retained, true)
  check('Prior photo remains the selected local catalog value', await editDish(till, dish).count(), 1)
  check('No prior photo release was requested before confirmation', releases, 0)

  if (retained) {
    await till.unroute(rpc('pos_pull'))
    await nameField(form).fill(renamed)
    await form.getByLabel('Категория *').selectOption('salads')
    const fixed = saveResponse(till, renamed)
    await save(form)
    const accepted = await fixed
    assert.ok(accepted.ok())
    assert.equal(storedPhoto(accepted), candidate, 'Correction reuses the uploaded original')
    await form.waitFor({ state: 'hidden' })
    const published = await assertCatalogPhoto(observer, renamed, candidate)
    assert.equal(published.id, originalItem.id)
    assert.equal(published.category_id, 'salads')
    const thumbnail = candidate.replace(/\.(webp|jpg)$/, '-t.$1')
    assert.equal(await photoStatus(observer, thumbnail), 200)
    await pull(till)
    const fresh = await openMenu()
    for (const page of [till, fresh]) {
      const editor = await edit(page, renamed)
      assert.equal(await editor.getByLabel('Категория *').inputValue(), 'salads')
      await editor.locator('img[alt="Фото блюда"]').waitFor()
      assert.equal(await editor.locator('img[alt="Фото блюда"]').getAttribute('src'), thumbnail)
    }
    const guest = await fresh.context().newPage()
    await guest.goto(`${base}/`)
    const guestImage = guest.locator(`img[src="${candidate}"]`)
    await guestImage.scrollIntoViewIfNeeded()
    await guest.waitForFunction((url) => Array.from(document.images).some((img) => img.getAttribute('src') === url && img.naturalWidth > 0), candidate)
    await guest.close()
  }
  assert.deepEqual(faults, [])
  console.log('PASS Storage failures, corrected category move with stable ID and photo, reload, fresh till and guest menu')
} finally {
  await browser.close()
}
