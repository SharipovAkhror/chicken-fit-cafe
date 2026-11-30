import assert from 'node:assert/strict'
import { chromium, devices } from 'playwright'

const server = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(['127.0.0.1', 'localhost'].includes(server.hostname), 'Use a local test database')
const base = server.origin
const rpc = base + '/rest/v1/rpc/'
const browser = await chromium.launch({ executablePath: process.env.CHROME })

async function login(viewport, pin) {
  const context = await browser.newContext({ ...viewport, serviceWorkers: 'block' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  const page = await context.newPage()
  page.setDefaultTimeout(45_000)
  await page.goto(base + '/pos')
  const field = page.getByLabel('PIN сотрудника')
  await field.fill(pin)
  await field.press('Enter')
  await page.getByRole('button', { name: 'Входящие доставки' }).waitFor()
  return page
}

try {
  const [phone, till] = await Promise.all([login(devices['iPhone 13'], '12345678'), login({ viewport: { width: 1080, height: 1920 } }, '1234')])
  const onTill = (name) => till.getByRole('button', { name })
  await onTill('С собой').click()
  await onTill(/^Борщ домашний,/).click()
  await phone.getByRole('button', { name: 'Доставка', exact: true }).click()
  await phone.getByRole('button', { name: /^Борщ домашний,/ }).click()
  await phone.getByRole('button', { name: /^Заказ ·/ }).click()
  const deliveryAddress = phone.getByLabel('Адрес', { exact: true })
  await deliveryAddress.fill('Тестовый адрес 10')
  await phone.getByLabel('Телефон', { exact: true }).fill('+998 00 000 00 00')
  const draft = await phone.waitForResponse((response) => response.ok() && response.url() === rpc + 'pos_apply_mutation' &&
    response.request().postDataJSON()?.p_payload?.deliveryAddress === 'Тестовый адрес 10')
  const id = draft.request().postDataJSON().p_payload.id
  await till.waitForResponse((response) => response.ok() && response.url() === rpc + 'pos_pull')
  assert.equal(await onTill(/^Доставки к приёму/).count(), 0, 'A saved draft does not alert the till')

  let firstDispatch
  await phone.route(rpc + 'pos_apply_mutation', async (route) => {
    const payload = route.request().postDataJSON()
    if (firstDispatch || payload.p_payload?.deliveryHandoff !== true) return route.continue()
    const response = await route.fetch()
    assert.ok(response.ok(), 'The server committed the delivery before losing its response')
    firstDispatch = payload
    await route.fulfill({ status: 503, json: { message: 'Fixture: lost delivery response' } })
  })
  await phone.getByRole('button', { name: 'Передать на кассу' }).click()
  await onTill('Доставки к приёму: 1').click()
  assert.ok(firstDispatch?.p_payload.id === id)
  const inbox = till.getByRole('dialog', { name: 'Входящие доставки' })
  await inbox.getByText('Тестовый адрес 10', { exact: true }).waitFor()
  assert.equal(await inbox.getByRole('button', { name: 'Открыть заказ' }).count(), 0, 'The active cart must stay open')
  await inbox.getByRole('button', { name: 'Закрыть' }).click()
  await till.reload()
  await onTill('Доставки к приёму: 1').click()
  const accept = inbox.getByRole('button', { name: /^Принять доставку №/ })
  await accept.click()
  await inbox.getByRole('status').filter({ hasText: /принял/ }).waitFor()
  await inbox.getByText('Все доставки приняты.').waitFor()
  await phone.getByText(/принял доставку в/).waitFor()
  console.log('PASS: draft, lost dispatch response, main till alert during active sale, reload, one acceptance and phone receipt.')
} finally {
  await browser.close()
}
