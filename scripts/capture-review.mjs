import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { chromium, devices } from 'playwright'

const base = new URL(process.env.BASE ?? 'http://127.0.0.1:3159')
const out = process.argv[2]
const revision = process.argv[3]
assert.ok(out && /^[a-f0-9]{40}$/.test(revision ?? '') && base.origin === 'http://127.0.0.1:3159',
  'Use the synthetic sales preview and specify a screenshot directory and expected full SHA.')
assert.equal(process.platform, 'win32', 'Capture the review screenshots from Windows.')
await mkdir(resolve(out), { recursive: true })

const browser = await chromium.launch({ executablePath: process.env.CHROME })
const images = {}
async function take(page, name) {
  const filename = name + '.png'
  const bytes = await page.screenshot({ path: join(out, filename), animations: 'disabled' })
  images[filename] = createHash('sha256').update(bytes).digest('hex')
}
const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' })

async function setup(name, viewport, mobile = false) {
  const context = await browser.newContext({ colorScheme: 'light', ...viewport })
  await context.route('**/*', (route) => new URL(route.request().url()).origin === base.origin ? route.continue() : route.abort())
  const page = await context.newPage()
  page.setDefaultTimeout(22_000)
  await page.goto(base.origin + '/pos')
  await page.getByText('Тестовая версия', { exact: true }).waitFor()
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  await button(page, 'Входящие доставки').waitFor()
  if (mobile) await button(page, 'Ещё').click()
  await page.getByRole(mobile ? 'menuitem' : 'button', { name: 'Настройки', exact: true }).click()
  await page.getByText(`Тестовая сборка ${revision.slice(0, 7)}`, { exact: true }).waitFor()
  await button(page, name).click()
  await button(page, 'Сохранить название').click()
  await page.getByText('Название сохранено на сервере', { exact: true }).waitFor()
  if (!mobile) {
    await page.getByText('Первый запуск кассы и телефона', { exact: true }).click()
    await page.evaluate(() => window.scrollTo(0, 0))
    await take(page, 'first-run')
  }
  await button(page, 'Столы').click()
  return { context, page }
}

async function coffee(page, keepDialog = false) {
  await button(page, 'С собой').click()
  await page.getByRole('tab', { name: 'Кофе', exact: true }).click()
  await button(page, /^Американо,/).click()
  const dialog = page.getByRole('dialog', { name: 'Американо', exact: true })
  await dialog.waitFor()
  if (keepDialog) await take(page, 'coffee')
  await button(dialog, /^L\s*·/).click()
}

try {
  const { page: windows, context } = await setup('Касса Windows', { viewport: { width: 1920, height: 1080 } })
  const { page: phone } = await setup('Телефон', devices['iPhone 13'], true)
  await take(windows, 'windows')
  await coffee(windows, true)
  await coffee(phone)
  await button(phone, /^Заказ ·/).click()
  await button(phone, 'Изменить: Американо (L)').waitFor()
  await take(phone, 'phone')

  await button(windows, 'Заказы').click()
  for (const source of ['Касса Windows', 'Телефон']) {
    await windows.getByText(`Создан на устройстве «${source}»`, { exact: true }).first().waitFor()
  }
  const orderRow = windows.getByText('Создан на устройстве «Телефон»', { exact: true }).first().locator('xpath=ancestor::tr')
  await orderRow.scrollIntoViewIfNeeded()
  await take(windows, 'history')

  await button(windows, 'Отчёты').click()
  await windows.getByRole('heading', { name: 'Блюда по выручке' }).waitFor()
  await take(windows, 'reports')

  await button(windows, 'Столы').click()
  await windows.waitForFunction(() => document.documentElement.dataset.posOffline === 'ready')
  await context.setOffline(true)
  await windows.getByText('Подключите интернет. Сохранённые операции ждут отправки.', { exact: true }).waitFor()
  await take(windows, 'offline')

  const { page: portrait } = await setup('Касса Windows', { viewport: { width: 1080, height: 1920 } })
  await take(portrait, 'portrait')
  await writeFile(join(out, 'capture.json'), JSON.stringify({
    revision, platform: process.platform, capturedAt: new Date().toISOString(), base: base.origin, images,
  }, null, 2))
  console.log('Captured Windows, portrait POS, phone, onboarding, coffee, history, reports and offline.')
} finally {
  await browser.close()
}
