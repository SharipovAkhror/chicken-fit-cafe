import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE ?? 'http://127.0.0.1:3100')
assert.ok(['127.0.0.1', 'localhost'].includes(base.hostname), 'Use a local ERP preview')
const paid = new Map()
let availability = false
let tries = 0
const staff = { id: 'recovery-cashier', name: 'Тестовый кассир', role: 'cashier' }
const dish = 'Борщ домашний'

const browser = await chromium.launch({ executablePath: process.env.CHROME })
try {
  const context = await browser.newContext({ viewport: { width: 720, height: 1280 }, serviceWorkers: 'block' })
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== base.origin) return route.abort()
    const rpc = url.pathname.split('/rest/v1/rpc/')[1]
    if (!rpc) return route.continue()
    const json = route.request().postDataJSON()
    let reply = null
    if (rpc === 'pos_login') reply = { token: 'recovery-token', expires_at: new Date(Date.now() + 3600_000).toISOString(), staff }
    if (rpc === 'pos_pull') reply = {
      server_time: new Date().toISOString(), staff, orders: [], shifts: [],
      tables: [{ id: '1', name: 'Стол 1', zone: 'Зал', capacity: 4, sort_order: 1 }],
      categories: [{ id: 'soup', title_ru: 'Супы', sort_order: 1 }],
      menu: [{ id: 'borscht', category_id: 'soup', name_ru: dish, price: 20000, unit: 'portion', is_kitchen: true, available: true }],
    }
    if (rpc === 'pos_roll_shift') reply = []
    if (rpc === 'pos_apply_mutation') {
      const payload = json.p_payload
      const stored = paid.has(json.p_mutation_id)
      if (json.p_kind === 'order.upsert' && payload.paymentStatus === 'paid') {
        tries++
        if (!stored) paid.set(json.p_mutation_id, payload)
        if (!availability) return route.fulfill({ status: 503, json: { message: 'Test lost the acknowledgement after acceptance' } })
      }
      reply = { duplicate: stored, result: { id: payload.id } }
    }
    await route.fulfill({ json: reply })
  })
  const page = await context.newPage()
  page.setDefaultTimeout(15_000)
  await page.goto(new URL('/pos', base).href)
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('1234')
  await pin.press('Enter')
  const nav = page.getByRole('navigation', { name: 'Разделы' })
  const table = page.getByRole('button', { name: /^Стол 1, свободен/ })
  await table.click()
  await page.getByRole('button', { name: new RegExp('^' + dish + ',') }).click()
  await page.getByRole('button', { name: /^Оплатить/ }).click()
  const checkout = page.getByRole('dialog', { name: /Оплата/ })
  await checkout.getByRole('radio', { name: 'Click / Payme' }).click()
  await checkout.getByRole('checkbox', { name: 'Печатать чек' }).uncheck()
  await Promise.all([
    page.waitForResponse((response) => response.url().endsWith('/pos_apply_mutation') && response.status() === 503),
    checkout.getByRole('button', { name: 'Оплачено', exact: true }).click(),
  ])
  await table.waitFor()
  await nav.getByRole('button', { name: 'Настройки', exact: true }).click()
  const queue = page.getByRole('region', { name: 'Обмен с сервером' })
  const waiting = queue.locator('dl > div').filter({ hasText: 'Ждут отправки' }).locator('dd')
  await waiting.filter({ hasText: /^1$/ }).waitFor()
  await page.reload()
  await nav.getByRole('button', { name: 'Настройки', exact: true }).click()
  await waiting.filter({ hasText: /^1$/ }).waitFor()
  await page.waitForFunction(() => {
    const control = [...document.querySelectorAll('button')].find((button) => button.textContent?.includes('Проверить связь'))
    return control && !control.disabled
  })
  assert.equal(paid.size, 1)
  availability = true
  await queue.getByRole('button', { name: 'Проверить связь' }).click()
  await waiting.filter({ hasText: /^0$/ }).waitFor({ timeout: 20_000 })
  assert.ok(tries >= 2, 'The pending payment was sent again after losing the first response')
  assert.equal(paid.size, 1, 'The retry kept the same payment mutation identifier')
  assert.equal([...paid.values()][0].total, 20000)
  console.log('PASS accepted payment, lost acknowledgement, reload and idempotent retry; queue 1 → 0')
} finally {
  await browser.close()
}
