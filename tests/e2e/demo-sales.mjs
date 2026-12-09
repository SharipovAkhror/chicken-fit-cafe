import assert from 'node:assert/strict'
import { chromium } from 'playwright'

const base = 'http://127.0.0.1:3159'
const rpc = `${base}/rest/v1/rpc`
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Samarkand' }).format(new Date())
const shiftDay = (offset) => new Date(Date.parse(today) + offset * 86_400_000).toISOString().slice(0, 10)
const weekDays = [-2, -1, 0].map(shiftDay)
const displayNumber = (value) => new Intl.NumberFormat('ru-RU').format(value)
const summary = (days) => {
  const quantity = days.reduce((sum, day) => sum + (new Date(day).getUTCDay() || 7), 0)
  return { orders: days.length * 3, revenue: quantity * 18000 + days.length * 63000,
    cash: quantity * 18000, click: days.length * 63000, quantity }
}

async function checkReport(page, main, period, days) {
  const expected = summary(days)
  const from = period === '7 дней' ? shiftDay(-6) : days[0]
  const to = days.at(-1)
  const response = page.waitForResponse((result) => {
    if (result.url() !== `${rpc}/report_sales` || result.request().method() !== 'POST') return false
    const body = result.request().postDataJSON()
    return body.p_from === from && body.p_to === to
  })
  await main.getByRole('button', { name: period, exact: true }).click()
  const report = await (await response).json()
  const { orders, revenue, cash, click } = report.totals
  assert.deepEqual({ orders, revenue, cash, click }, {
    orders: expected.orders, revenue: expected.revenue, cash: expected.cash, click: expected.click,
  })

  const revenuePanel = main.locator('.panel').filter({ has: page.getByText('Выручка', { exact: true }) })
  await revenuePanel.locator('> strong').filter({ hasText: displayNumber(expected.revenue) }).waitFor()
  const byDay = main.getByText('Суммы по дням', { exact: true })
  const details = byDay.locator('..')
  if (await details.getAttribute('open') === null) await byDay.click()
  const renderedDays = await details.locator('tbody tr').evaluateAll((rows) => rows.map((row) => [
    row.querySelector('time').dateTime,
    ...Array.from(row.querySelectorAll('td'), (cell) => Number(cell.textContent.replace(/\s/g, ''))).slice(1),
  ]))
  const expectedRows = days.map((day) => {
    const { orders, revenue, cash, click } = summary([day])
    return [day, orders, revenue, cash, click]
  })
  assert.deepEqual(renderedDays, expectedRows)

  const payments = main.getByRole('region', { name: 'Способы оплаты' })
  await payments.getByText('Наличные', { exact: true }).locator('../..').getByText(displayNumber(expected.cash), { exact: true }).waitFor()
  await payments.getByText('Click / Payme', { exact: true }).locator('../..').getByText(displayNumber(expected.click), { exact: true }).waitFor()

  const channels = main.getByRole('heading', { name: 'Каналы продаж' }).locator('..')
  for (const [label, amount] of [['В зале', expected.cash], ['С собой', days.length * 28000], ['Доставка', days.length * 35000]]) {
    const row = channels.getByText(label, { exact: true }).locator('../..')
    await row.getByText(`${displayNumber(amount)} сум`, { exact: true }).waitFor()
    await row.getByText(`${days.length} чеков`, { exact: true }).waitFor()
  }
  const dishes = main.getByRole('heading', { name: 'Блюда по выручке' }).locator('..')
  for (const [dish, quantity, amount] of [
    ['Демо · Суп с курицей', expected.quantity, expected.cash],
    ['Демо · Самса', days.length * 2, days.length * 28000],
    ['Демо · Курица с гарниром', days.length, days.length * 27000],
  ]) {
    const row = dishes.getByRole('cell', { name: dish, exact: true }).locator('..')
    await row.getByRole('cell', { name: `${quantity} шт.`, exact: true }).waitFor()
    await row.getByRole('cell', { name: displayNumber(amount), exact: true }).waitFor()
  }

  const file = page.waitForEvent('download')
  await main.getByRole('button', { name: 'Скачать CSV' }).click()
  const download = await file
  assert.equal(download.suggestedFilename(), `chicken-fit-sales-${from}-${to}.csv`)
  const chunks = []
  for await (const chunk of await download.createReadStream()) chunks.push(chunk)
  const csv = Buffer.concat(chunks).toString('utf8').trim().split('\r\n')
  assert.match(csv[0], /^Дата оплаты;Чеки;Выручка \(сум\);Наличные \(сум\);Click \/ Payme \(сум\);/)
  assert.deepEqual(csv.slice(1), expectedRows.map((row) => [...row, 0].join(';')))
  console.log(`${period}: ${expected.orders} чеков, ${expected.revenue} сум, данные PostgreSQL, экран и CSV совпадают`)
}

const browser = await chromium.launch({ executablePath: process.env.CHROME })
try {
  for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
    const context = await browser.newContext({ viewport, serviceWorkers: 'block' })
    context.setDefaultTimeout(10_000)
    try {
      await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
      await context.routeWebSocket('**/*', (socket) => socket.close())
      const page = await context.newPage()
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(`${base}/pos`)
      const pin = page.getByLabel('PIN сотрудника')
      await pin.fill('12345678')
      await pin.press('Enter')
      const main = page.getByRole('main')
      const nav = page.getByRole('navigation', { name: 'Разделы' })
      if (viewport.width === 390) {
        await nav.getByRole('button', { name: 'Ещё', exact: true }).click()
        await page.getByRole('menuitem', { name: 'Отчёты', exact: true }).click()
      } else {
        await nav.getByRole('button', { name: 'Отчёты', exact: true }).click()
      }
      await main.getByRole('heading', { name: 'Блюда по выручке' }).waitFor()
      console.log(`Экран ${viewport.width} × ${viewport.height}`)
      await checkReport(page, main, 'Вчера', [shiftDay(-1)])
      await checkReport(page, main, 'Сегодня', [today])
      await checkReport(page, main, '7 дней', weekDays)
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'Горизонтальная прокрутка страницы')

      await main.getByLabel('С даты').fill('2000-01-01')
      await main.getByLabel('По дату').fill('2000-01-01')
      const empty = main.getByText('За выбранный период нет оплаченных заказов.', { exact: true })
      const error = main.getByRole('alert').filter({ hasText: 'Отчёт не загрузился. Нажмите «Обновить».' })
      await empty.waitFor()
      assert.equal(await error.count(), 0)
      await page.route(`${rpc}/report_sales`, (route) => route.fulfill({ status: 500, json: { message: 'demo failure' } }))
      await main.getByRole('button', { name: 'Обновить' }).click()
      await error.waitFor()
      assert.equal(await empty.count(), 0)
      assert.deepEqual(errors, [])
    } finally {
      await context.close()
    }
  }
} finally {
  await browser.close()
}
