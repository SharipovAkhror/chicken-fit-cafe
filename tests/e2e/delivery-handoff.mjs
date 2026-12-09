import assert from 'node:assert/strict'
import { chromium, devices } from 'playwright'

const server = new URL(process.env.BASE ?? 'http://127.0.0.1:3110')
assert.ok(['127.0.0.1', 'localhost'].includes(server.hostname), 'Use a local test database')
const base = server.origin
const rpc = base + '/rest/v1/rpc/'
const browser = await chromium.launch({ executablePath: process.env.CHROME })

async function login(viewport, name, mobile = false) {
  const context = await browser.newContext({ ...viewport, serviceWorkers: 'block' })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base ? route.continue() : route.abort())
  await context.routeWebSocket('**/*', (socket) => socket.close())
  const page = await context.newPage()
  page.setDefaultTimeout(45_000)
  await page.goto(base + '/pos')
  const field = page.getByLabel('PIN сотрудника')
  await field.fill('12345678')
  const loginResponse = page.waitForResponse((response) => response.ok() && response.url() === rpc + 'pos_login')
  await field.press('Enter')
  const response = await loginResponse
  const { token, staff } = await response.json()
  const device = response.request().postDataJSON().p_device_id
  await page.getByRole('button', { name: 'Входящие доставки' }).waitFor()
  if (mobile) await page.getByRole('button', { name: 'Ещё', exact: true }).click()
  await page.getByRole(mobile ? 'menuitem' : 'button', { name: 'Настройки', exact: true }).click()
  await page.getByRole('button', { name, exact: true }).click()
  await page.getByRole('button', { name: 'Сохранить название' }).click()
  await page.getByRole('status').filter({ hasText: 'Название сохранено на сервере' }).waitFor()
  await page.getByText(`Код браузера ${device.slice(-6)}`, { exact: true }).waitFor()
  await page.getByRole('button', { name: 'Столы', exact: true }).click()
  return { page, token, staff, device }
}

try {
  const [mobile, desktop] = await Promise.all([
    login(devices['iPhone 13'], 'Телефон', true),
    login({ viewport: { width: 1080, height: 1920 } }, 'Касса Windows'),
  ])
  const { page: phone } = mobile
  const { page: till } = desktop
  assert.equal(mobile.staff.id, desktop.staff.id)
  assert.notEqual(mobile.device, desktop.device)
  assert.notEqual(mobile.token, desktop.token)
  const onTill = (name) => till.getByRole('button', { name, exact: typeof name === 'string' })
  const deviceLabelRpc = rpc + 'pos_set_device_label'
  const rename = till.getByRole('textbox', { name: 'Название в истории заказов' })
  const pending = till.getByRole('status').filter({ hasText: 'Новое название ещё не дошло до сервера' })
  await onTill('Настройки').click()
  await till.route(deviceLabelRpc, (route) => route.fulfill({ status: 503, json: { message: 'Fixture: failed rename' } }))
  await rename.fill('Проба переименования')
  await onTill('Сохранить название').click()
  await pending.waitFor()
  await till.reload()
  await onTill('Настройки').click()
  await pending.waitFor()
  assert.equal(await rename.inputValue(), 'Проба переименования')
  await till.unroute(deviceLabelRpc)
  await onTill('Касса Windows').click()
  await onTill('Сохранить название').click()
  await till.getByRole('status').filter({ hasText: 'Название сохранено на сервере' }).waitFor()
  assert.equal(await pending.count(), 0)
  await onTill('Столы').click()
  await onTill('С собой').click()
  const tillDraft = till.waitForResponse((response) => response.ok() && response.url() === rpc + 'pos_apply_mutation' &&
    response.request().postDataJSON()?.p_payload?.type === 'takeaway')
  await onTill(/^Борщ домашний,/).click()
  const tillId = (await tillDraft).request().postDataJSON().p_payload.id
  await phone.getByRole('button', { name: 'Доставка', exact: true }).click()
  await phone.getByRole('button', { name: /^Борщ домашний,/ }).click()
  await phone.getByRole('button', { name: /^Заказ ·/ }).click()
  const deliveryAddress = phone.getByLabel('Адрес', { exact: true })
  await deliveryAddress.fill('Тестовый адрес 10')
  await phone.getByLabel('Телефон', { exact: true }).fill('+998 00 000 00 00')
  const draft = await phone.waitForResponse((response) => response.ok() && response.url() === rpc + 'pos_apply_mutation' &&
    response.request().postDataJSON()?.p_payload?.deliveryAddress === 'Тестовый адрес 10')
  const id = draft.request().postDataJSON().p_payload.id
  for (const { page, token } of [desktop, mobile]) {
    const pull = await page.request.post(rpc + 'pos_pull', { data: { p_token: token, p_since: null } })
    assert.ok(pull.ok())
    const { orders } = await pull.json()
    assert.equal(orders.find((order) => order.id === tillId)?.created_device_label, 'Касса Windows')
    assert.equal(orders.find((order) => order.id === id)?.created_device_label, 'Телефон')
  }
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
  console.log('PASS: same staff on distinct devices, both sources on each device, lost dispatch response, one acceptance and phone receipt.')
} finally {
  await browser.close()
}
