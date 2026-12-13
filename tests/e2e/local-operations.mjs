import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const server = new URL(process.env.BASE ?? 'http://127.0.0.1:3100')
assert.ok(['127.0.0.1', 'localhost'].includes(server.hostname), 'Use the local preview')
const base = server.origin
const rpc = base + '/rest/v1/rpc/'
const browser = await chromium.launch({ executablePath: process.env.CHROME })
const errors = []
const dish = 'Борщ домашний'

async function login(path, pin, prepare = () => {}) {
  const context = await browser.newContext({
    viewport: { width: 1080, height: 1920 },
    serviceWorkers: 'block',
  })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  await context.addInitScript(() => { window.print = () => {} })
  const page = await context.newPage()
  await prepare(page)
  page.on('pageerror', (error) => errors.push(error.message))
  await page.goto(base + path)
  const field = page.getByLabel('PIN сотрудника')
  if (path === '/pos') await field.fill(pin)
  else for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click()
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url() === rpc + 'pos_login' && response.request().method() === 'POST'),
    path === '/pos' ? field.press('Enter') : page.getByRole('button', { name: 'Войти', exact: true }).click(),
  ])
  assert.ok(response.ok(), 'Вход через локальный RPC')
  return page
}

const money = (text) => Number(text.replace(/\s/g, ''))

async function salesCsv(page) {
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Скачать CSV' }).click()
  const chunks = []
  for await (const chunk of await (await download).createReadStream()) chunks.push(chunk)
  const [, row] = Buffer.concat(chunks).toString('utf8').trim().split('\r\n')
  const [, count, revenue, , click] = row?.split(';') ?? []
  return { count: Number(count ?? 0), revenue: Number(revenue ?? 0), click: Number(click ?? 0) }
}

async function sales(page) {
  const main = page.getByRole('main')
  const metric = (name) => main.locator('.panel').filter({ has: page.getByText(name, { exact: true }) }).locator('> strong')
  const count = money(await metric('Оплачено заказов').innerText())
  const revenue = money(await metric('Выручка').innerText())
  const click = money(await metric('Click / Payme').innerText())
  const dishRow = main.getByRole('row').filter({ has: page.getByRole('cell', { name: dish, exact: true }) })
  const cells = await dishRow.getByRole('cell').allTextContents()
  const quantity = cells.length ? money(cells[1].replace(/\s*шт\.$/, '')) : 0
  return { count, revenue, click, quantity, dishNet: cells.length ? money(cells[2]) : 0 }
}

try {
  const pullGate = Promise.withResolvers()
  const till = await login('/pos', '12345678', (page) => page.route(rpc + 'pos_pull', async (route) => {
    await pullGate.promise
    await route.continue()
  }))
  const synced = till.getByTitle('Синхронизировано', { exact: true })
  try {
    await till.locator('[role="status"][title="Проверяем связь"], [role="status"][title="Отправка"]').waitFor()
    assert.equal(await synced.count(), 0)
  } finally {
    pullGate.resolve()
  }
  await synced.waitFor()
  console.log('PASS касса подтверждает синхронизацию после ответа PostgreSQL')
  const kitchen = await login('/kds', '0000')
  const nav = (name) => till.getByRole('navigation', { name: 'Разделы' }).getByRole('button', { name, exact: true }).click()
  await nav('Отчёты')
  const before = await sales(till)

  await nav('Смена')
  await till.getByRole('heading', { name: /^(Смена закрыта|Открыта смена)/ }).waitFor()
  if (await till.getByRole('button', { name: 'Открыть вручную' }).isVisible()) {
    await till.getByRole('button', { name: 'Открыть вручную' }).click()
    await till.getByRole('textbox', { name: 'Наличные, сум' }).fill('100000')
    await till.getByRole('button', { name: 'Открыть смену', exact: true }).click()
  } else if (await till.getByRole('button', { name: 'Указать размен' }).isVisible()) {
    await till.getByRole('button', { name: 'Указать размен' }).click()
    await till.getByRole('textbox', { name: 'Наличные, сум' }).fill('100000')
    await till.getByRole('button', { name: 'Сохранить', exact: true }).click()
    await till.getByText('Размен при открытии · 100 000 сум', { exact: true }).waitFor()
  }
  const openShift = till.getByRole('heading', { name: /^Открыта смена №\d+$/ })
  const shiftNumber = (await openShift.innerText()).match(/№(\d+)$/)[1]
  await synced.waitFor()

  await nav('Столы')
  const firstFreeTable = till.getByRole('button', { name: /^Стол \d+, свободен$/ }).first()
  const table = (await firstFreeTable.getAttribute('aria-label')).split(',')[0]
  const freeTable = till.getByRole('button', { name: table + ', свободен', exact: true })
  await freeTable.click()
  await till.getByRole('textbox', { name: 'Поиск блюда' }).fill(dish)
  await till.getByRole('button', { name: new RegExp('^' + dish + ',') }).click()
  const main = till.getByRole('main')
  await main.getByRole('button', { name: 'Отправить на кухню', exact: true }).click()
  await till.getByRole('button', { name: new RegExp('^' + table + ', занят,') }).waitFor()
  await nav('Кухня')
  await main.getByRole('listitem').getByText('1 × ' + dish, { exact: true }).first().waitFor()
  await nav('Столы')
  await till.getByRole('button', { name: new RegExp('^' + table + ', занят,') }).click()
  const payButton = main.getByRole('button', { name: /^Оплатить/ })
  const amount = money((await main.locator('.ticket-total').innerText()).replace('сум', ''))
  assert.ok(amount > 0)
  await payButton.click()
  const payment = till.getByRole('dialog', { name: /Оплата · заказ №\d+/ })
  const orderNumber = (await payment.getByRole('heading').innerText()).match(/№(\d+)$/)[1]
  const ticket = kitchen.getByRole('article')
    .filter({ has: kitchen.getByText('№' + orderNumber, { exact: true }) })
    .filter({ has: kitchen.getByText(new RegExp('^' + table + '(?: · оплачен)?$')) })
  await ticket.getByRole('listitem').getByText('1 × ' + dish, { exact: true }).waitFor()
  await synced.waitFor()
  const paymentRpc = rpc + 'pos_apply_mutation'
  const isPaidOrder = (request) => {
    if (request.url() !== paymentRpc || request.method() !== 'POST') return false
    const body = request.postDataJSON()
    return body.p_kind === 'order.upsert' && body.p_payload.paymentStatus === 'paid'
  }
  let firstPayment
  await till.route(paymentRpc, async (route) => {
    if (firstPayment || !isPaidOrder(route.request())) return route.continue()
    const applied = await route.fetch()
    assert.ok(applied.ok(), 'PostgreSQL must record the payment before the response is lost')
    assert.equal((await applied.json()).duplicate, false)
    firstPayment = route.request().postDataJSON()
    await route.fulfill({ status: 503, json: { message: 'Fixture: lost payment response' } })
  })
  const retry = till.waitForResponse((response) => response.ok() && isPaidOrder(response.request()))
  await payment.getByRole('radio', { name: 'Click / Payme' }).click()
  await payment.getByRole('checkbox', { name: 'Печатать чек' }).uncheck()
  await till.context().setOffline(true)
  await payment.getByRole('button', { name: 'Оплачено', exact: true }).click()
  const toast = till.getByRole('status').filter({ hasText: /оплачен и закрыт/ })
  await toast.waitFor()
  assert.match(await toast.innerText(), new RegExp('№' + orderNumber + ' оплачен'))
  await freeTable.waitFor()
  assert.equal(firstPayment, undefined, 'The payment is still local while the browser is offline')
  await till.context().setOffline(false)
  const retriedPayment = await retry
  assert.equal((await retriedPayment.json()).duplicate, true)
  assert.deepEqual(retriedPayment.request().postDataJSON(), firstPayment)
  await till.unroute(paymentRpc)
  await ticket.getByText(table + ' · оплачен', { exact: true }).waitFor()
  await ticket.getByRole('button', { name: 'Начать' }).click()
  await ticket.getByRole('button', { name: 'Готово' }).click()
  const [served] = await Promise.all([
    kitchen.waitForResponse((response) => {
      const request = response.request()
      if (response.url() !== rpc + 'pos_apply_mutation' || request.method() !== 'POST') return false
      const body = request.postDataJSON()
      return body.p_kind === 'order.set_status' && body.p_payload.status === 'completed'
    }),
    ticket.getByRole('button', { name: 'Выдано' }).click(),
  ])
  assert.ok(served.ok(), 'Выдача сохранена в PostgreSQL')
  await ticket.waitFor({ state: 'detached' })
  console.log('PASS оплаченный заказ освобождает стол, остаётся у кухни до выдачи')

  await nav('Отчёты')
  await till.getByRole('heading', { name: 'Блюда по выручке' }).waitFor()
  const after = await sales(till)
  assert.deepEqual(after, {
    count: before.count + 1,
    revenue: before.revenue + amount,
    click: before.click + amount,
    quantity: before.quantity + 1,
    dishNet: before.dishNet + amount,
  })
  const observer = await login('/pos', '12345678')
  const observerNav = observer.getByRole('navigation', { name: 'Разделы' })
  await observerNav.getByRole('button', { name: 'Заказы', exact: true }).click()
  const receipt = observer.getByRole('row').filter({
    has: observer.getByRole('button', { name: 'Печать чека ' + orderNumber, exact: true }),
  })
  await receipt.getByRole('cell', { name: 'Click / Payme', exact: true }).waitFor()
  assert.equal(await receipt.count(), 1)
  await observerNav.getByRole('button', { name: 'Отчёты', exact: true }).click()
  assert.deepEqual(await sales(observer), after)
  assert.deepEqual(await salesCsv(observer), { count: after.count, revenue: after.revenue, click: after.click })
  await observer.context().close()
  console.log('PASS офлайн-оплата с потерей ответа даёт один чек в истории, отчёте и CSV второй кассы')
  await nav('Смена')
  const reportRpc = rpc + 'report_shift'
  await till.route(reportRpc, (route) => route.abort('failed'))
  await till.getByRole('button', { name: 'Закрыть смену (Z)' }).click()
  await till.getByRole('textbox', { name: 'Наличные, сум' }).fill('100000')
  await till.getByRole('button', { name: 'Подтвердить закрытие' }).click()
  await till.getByText('Закрытие записано на этой кассе. Итог ждёт подтверждения сервера.', { exact: true }).waitFor()
  await till.unroute(reportRpc)
  await till.getByRole('heading', { name: 'Последняя закрытая смена №' + shiftNumber, exact: true }).waitFor()
  await synced.waitFor()
  await till.reload()
  await nav('Смена')
  await till.getByRole('button', { name: 'Итог смены (Z)' }).click()
  await till.getByRole('heading', { name: 'Итог смены (Z) · №' + shiftNumber, exact: true }).waitFor()
  await till.getByText('Пересчитано', { exact: true }).locator('..').getByText('100 000 сум', { exact: true }).waitFor()
  console.log('PASS продажи и итог смены с фактическими наличными')

  const guest = 'Тестовый гость ' + Date.now()
  await nav('Долги')
  await till.getByRole('button', { name: 'Новый долг' }).click()
  await till.getByRole('textbox', { name: 'Имя', exact: true }).fill(guest)
  await till.getByRole('spinbutton', { name: 'Сумма, сум' }).fill('45000')
  await till.getByRole('button', { name: 'Подтвердить' }).click()
  const account = till.getByRole('article').filter({ has: till.getByRole('heading', { name: guest, exact: true }) })
  await account.getByText('45 000 сум', { exact: true }).waitFor()
  await account.getByRole('button', { name: 'Погасить часть' }).click()
  await till.getByRole('spinbutton', { name: 'Сумма, сум' }).fill('5000')
  await till.getByRole('button', { name: 'Подтвердить' }).click()
  await account.getByText('40 000 сум', { exact: true }).waitFor()
  await account.getByRole('button', { name: 'Закрыть', exact: true }).click()
  await till.getByRole('button', { name: 'Подтвердить' }).click()
  await account.waitFor({ state: 'detached' })
  await till.reload()
  await nav('Долги')
  await till.getByRole('checkbox', { name: 'Показать закрытые' }).check()
  await account.getByText('Погашен', { exact: true }).waitFor()
  await account.getByRole('button', { name: 'История' }).click()
  const history = till.getByRole('dialog').getByRole('listitem')
  await history.getByText('Начисление · 45 000 сум', { exact: true }).waitFor()
  await history.getByText('Погашение · 5 000 сум', { exact: true }).waitFor()
  await history.getByText('Полное погашение · 40 000 сум', { exact: true }).waitFor()
  assert.equal(await history.count(), 3)
  assert.deepEqual(errors, [])
  console.log('PASS долг без телефона, частичное погашение и три записи истории после перезагрузки')
} finally {
  await browser.close()
}
