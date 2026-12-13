import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { chromium } from 'playwright'

const server = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(['127.0.0.1', 'localhost'].includes(server.hostname), 'Use the local preview')
const base = server.origin
const screenshots = process.env.COFFEE_SCREENSHOTS
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const expected = [
  { id: 'm', label: 'M', price: 15000 },
  { id: 'l', label: 'L', price: 17000 },
  { id: 'xl', label: 'XL', price: 20000 },
]
const money = (text) => Number(text.replace(/\D/g, ''))

async function pos(viewport) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  const page = await context.newPage()
  await page.goto(base + '/pos')
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  await page.getByTitle('Синхронизировано', { exact: true }).waitFor()
  return page
}

try {
  const desktop = await pos({ width: 1440, height: 900 })
  const nav = desktop.getByRole('navigation', { name: 'Разделы' })
  await nav.getByRole('button', { name: 'Столы', exact: true }).click()
  const free = desktop.getByRole('button', { name: /^Стол \d+, свободен$/ }).first()
  const table = (await free.getAttribute('aria-label')).split(',')[0]
  await free.click()
  await desktop.getByRole('tab', { name: 'Кофе', exact: true }).click()
  const coffee = desktop.getByRole('button', { name: /^Американо,/ })
  const dialog = desktop.getByRole('dialog', { name: 'Американо', exact: true })
  const coffeePhoto = coffee.locator('img[src="/menu/thumb/coffee-americano.webp"]')
  await coffeePhoto.waitFor({ state: 'visible' })
  assert.equal(await coffeePhoto.evaluate((image) => image.decode().then(() => image.naturalWidth)), 240)

  await coffee.click()
  assert.equal(await dialog.getByRole('button', { name: /^S\s*·/ }).count(), 0)
  assert.equal(await dialog.getByRole('button', { name: /^(M|L|XL)\s*·/ }).count(), 3)
  if (screenshots) {
    await mkdir(screenshots, { recursive: true })
    await desktop.screenshot({ path: join(screenshots, 'coffee-desktop.png'), animations: 'disabled' })
  }
  const sync = desktop.waitForResponse((response) => {
    const request = response.request()
    if (request.method() !== 'POST' || response.url() !== base + '/rest/v1/rpc/pos_apply_mutation') return false
    const body = request.postDataJSON()
    return body.p_kind === 'order.upsert' && body.p_payload.items?.filter((item) => item.id === 'coffee-americano').length === 3
  })
  for (const [index, option] of expected.entries()) {
    if (index) await coffee.click()
    const choice = dialog.getByRole('button', { name: new RegExp('^' + option.label + '\\s*·') })
    assert.equal(money(await choice.innerText()), option.price)
    await choice.click()
    const line = desktop.getByRole('list', { name: 'Позиции заказа' }).getByRole('button', { name: 'Изменить: Американо (' + option.label + ')', exact: true })
    assert.equal(money(await line.innerText()), option.price)
  }
  assert.equal(money(await desktop.locator('.ticket-total').innerText()), 52000)
  const committed = await sync
  assert.ok(committed.ok(), 'PostgreSQL accepted the order')
  const snapshots = committed.request().postDataJSON().p_payload.items
  assert.deepEqual(snapshots.map(({ name, price, originalPrice, pricedVariantId }) => [name, price, originalPrice, pricedVariantId]),
    expected.map(({ id, label, price }) => ['Американо (' + label + ')', price, price, id]))

  const phone = await pos({ width: 390, height: 844 })
  await phone.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name: 'Столы', exact: true }).click()
  await phone.getByRole('button', { name: new RegExp('^' + table + ', занят,') }).click()
  await phone.getByRole('button', { name: /^Заказ · 3 поз\./ }).click()
  for (const option of expected) {
    await phone.getByRole('button', { name: 'Изменить: Американо (' + option.label + ')', exact: true }).waitFor()
  }
  assert.equal(money(await phone.locator('.ticket-total').innerText()), 52000)
  if (screenshots) await phone.screenshot({ path: join(screenshots, 'coffee-phone.png'), animations: 'disabled' })

  console.log('PASS Coffee M, L and XL retain exact amounts and sizes on the phone')
} finally {
  await browser.close()
}
