import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const origin = 'http://127.0.0.1:3110'
const rpc = `${origin}/rest/v1/rpc/`
const time = Date.now()
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const nav = (page, name) => page.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name, exact: true }).click()
const heading = (page, name) => page.getByRole('heading', { name })
const sync = (page) => page.getByTitle('Синхронизировано', { exact: true }).waitFor()

async function onlineTill() {
  const ctx = await browser.newContext({ viewport: { width: 1080, height: 1920 }, serviceWorkers: 'block' })
  await ctx.route('**/*', (route) => {
    if (new URL(route.request().url()).origin !== origin) return route.abort()
    if (route.request().url() === rpc + 'pos_roll_shift') return route.fulfill({ json: [] })
    return route.continue()
  })
  const page = await ctx.newPage()
  await page.clock.setFixedTime(new Date(time))
  await page.goto(origin + '/pos')
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  const [login] = await Promise.all([
    page.waitForResponse((response) => response.url() === rpc + 'pos_login'),
    pin.press('Enter'),
  ])
  const { token } = await login.json()
  assert.ok(token, 'Local test credentials must return a session')
  await sync(page)
  await nav(page, 'Смена')
  await heading(page, 'Смена закрыта').waitFor()
  return { ctx, page, token }
}

async function openOffline(page, cash) {
  await page.getByRole('button', { name: 'Открыть вручную' }).click()
  await page.getByLabel('Наличные, сум').fill(String(cash))
  await page.getByRole('button', { name: 'Открыть смену', exact: true }).click()
  await heading(page, /^Открыта смена/).waitFor()
}

async function call(till, name, payload) {
  const response = await till.ctx.request.post(rpc + name, { data: { p_token: till.token, ...payload } })
  assert.equal(response.status(), 200, name)
  return response.json()
}

function mutation(page, predicate) {
  return page.waitForResponse((response) => response.url() === rpc + 'pos_apply_mutation' &&
    response.ok() && predicate(response.request().postDataJSON()), { timeout: 30_000 })
}

let winner
let drawer
try {
  const [first, second] = await Promise.all([onlineTill(), onlineTill()])
  winner = first
  await Promise.all([first.ctx.setOffline(true), second.ctx.setOffline(true)])
  await Promise.all([openOffline(first.page, 100_000), openOffline(second.page, 70_000)])
  await nav(second.page, 'Столы')
  await second.page.getByRole('button', { name: 'С собой', exact: true }).click()
  await second.page.getByRole('button', { name: /^Борщ домашний,/ }).click()
  await second.page.getByRole('button', { name: /^Оплатить/ }).click()
  const checkout = second.page.getByRole('dialog', { name: /Оплата/ })
  await checkout.getByRole('radio', { name: 'Click / Payme' }).click()
  await checkout.getByRole('checkbox', { name: 'Печатать чек' }).uncheck()
  await checkout.getByRole('button', { name: 'Оплачено', exact: true }).click()
  await nav(second.page, 'Смена')
  await second.page.getByRole('button', { name: 'Закрыть смену (Z)' }).click()
  await second.page.getByLabel('Наличные, сум').fill('137000')
  await second.page.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await heading(second.page, 'Закрытие ждёт подтверждения').waitFor()

  const reconnectAt = time + 12_000
  await Promise.all([first.page, second.page].map((page) => page.clock.setFixedTime(new Date(reconnectAt))))
  const isOpen = (entry) => entry.p_kind === 'shift.upsert' && entry.p_payload.status === 'open'
  const canonical = mutation(first.page, isOpen)
  await first.ctx.setOffline(false)
  await nav(first.page, 'Настройки')
  await first.page.getByRole('button', { name: 'Проверить связь' }).click()
  drawer = (await (await canonical).json()).result.id
  assert.ok(drawer)

  let lost
  await second.page.route(rpc + 'pos_apply_mutation', async (route) => {
    const request = route.request().postDataJSON()
    if (lost || !isOpen(request)) return route.continue()
    const response = await route.fetch()
    lost = { ...request, ...await response.json() }
    return route.fulfill({ status: 503, json: { message: 'Fixture: lost acknowledgement after server commit' } })
  })
  const loss = second.page.waitForResponse((reply) => reply.url() === rpc + 'pos_apply_mutation' && reply.status() === 503)
  await second.ctx.setOffline(false)
  await nav(second.page, 'Настройки')
  await second.page.getByRole('button', { name: 'Проверить связь' }).click()
  await loss
  assert.equal(lost.result.ignored, 'shift_open_conflict')
  assert.equal(lost.result.canonical_shift_id, drawer)
  assert.notEqual(lost.p_payload.id, drawer)

  await second.page.waitForFunction(({ id, retryAfter }) => new Promise((resolve) => {
    const opening = indexedDB.open('cf2')
    opening.onerror = () => resolve(false)
    opening.onsuccess = () => {
      const db = opening.result
      const row = db.transaction('outbox').objectStore('outbox').index('mutationId').get(id)
      row.onsuccess = () => { db.close(); resolve(row.result?.nextAttemptAt > retryAfter) }
      row.onerror = () => { db.close(); resolve(false) }
    }
  }), { id: lost.p_mutation_id, retryAfter: reconnectAt }, { polling: 100 })
  await second.page.clock.setFixedTime(new Date(reconnectAt + 20_000))
  const duplicate = mutation(second.page, isOpen)
  const sale = mutation(second.page, (entry) => entry.p_kind === 'order.upsert' && entry.p_payload.paymentStatus === 'paid')
  const close = mutation(second.page, (entry) => entry.p_kind === 'shift.upsert' && entry.p_payload.status === 'closed')
  await second.page.reload()
  await nav(second.page, 'Настройки')
  await second.page.getByRole('button', { name: 'Проверить связь' }).click()
  const [retried, paid, rejected] = await Promise.all([duplicate, sale, close])
  assert.equal(retried.request().postDataJSON().p_mutation_id, lost.p_mutation_id)
  assert.deepEqual(await retried.json(), { duplicate: true, result: lost.result })
  assert.equal(paid.request().postDataJSON().p_payload.shiftId, lost.p_payload.id)
  const ignored = (await rejected.json()).result
  assert.equal(ignored.ignored, 'shift_alias_close')
  assert.equal(ignored.canonical_shift_id, drawer)
  await second.page.getByText(/Размен с этой кассы сохранён отдельно/).waitFor()
  await second.page.getByText(/Пересчёт сохранён отдельно/).waitFor()
  await second.page.reload()
  await second.page.getByText(/Размен · 70\s000 сум/).waitFor()
  await second.page.getByText(/Пересчитано · 137\s000 сум/).waitFor()
  await second.page.getByText(/Пересчёт сохранён отдельно/).waitFor()
  await sync(second.page)
  await nav(second.page, 'Смена')
  await heading(second.page, /^Открыта смена/).waitFor()
  const state = await call(first, 'pos_pull', { p_since: null })
  assert.deepEqual(state.shifts.filter((shift) => shift.status === 'open').map((shift) => shift.id), [drawer])
  assert.equal(state.orders.find((order) => order.id === paid.request().postDataJSON().p_payload.id)?.shift_id, drawer)
  const report = await call(first, 'report_shift', { p_shift_id: drawer })
  assert.equal(report.initial_cash, 100_000)
  assert.equal(report.counted_cash, null)
  assert.equal(report.orders_count, 1)
  assert.equal(report.cash_revenue, 0)
  assert.equal(report.click_revenue, paid.request().postDataJSON().p_payload.total)
  console.log('PASS isolated two tills: offline opens, lost ACK, resumed checkout and separate losing count')
} finally {
  try {
    if (winner && drawer) {
      await call(winner, 'pos_apply_mutation', {
        p_mutation_id: randomUUID(), p_kind: 'shift.upsert',
        p_payload: { id: drawer, status: 'closed', closedAt: new Date(time + 1000).toISOString(), countedCash: 100_000 },
      })
    }
  } finally {
    await browser.close()
  }
}
