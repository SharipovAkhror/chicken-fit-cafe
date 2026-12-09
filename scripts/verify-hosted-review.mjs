import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { chromium } from 'playwright'

const [origin, accessFile, revision] = process.argv.slice(2)
assert.match(origin ?? '', /^https:\/\/[a-z0-9-]+\.vercel\.run$/)
assert.match(revision ?? '', /^[a-f0-9]{40}$/)
const { password } = JSON.parse(await readFile(accessFile, 'utf8'))
for (const path of ['/pos', '/review', '/review/windows.png', '/review/capture.json', '/pos-offline.js']) {
  assert.equal((await fetch(origin + path)).status, 401, path + ' requires review access')
}

const browser = await chromium.launch({ executablePath: process.env.CHROME })
try {
  const context = await browser.newContext({ viewport: { width: 1366, height: 768 } })
  context.setDefaultTimeout(25_000)
  const page = await context.newPage()
  await page.goto(origin + '/access')
  await page.getByLabel('Пароль для просмотра').fill(password)
  await page.getByRole('button', { name: 'Открыть кассу' }).click()
  await page.getByText('Тестовая версия', { exact: true }).waitFor()
  const pin = page.getByLabel('PIN сотрудника')
  await pin.fill('12345678')
  await pin.press('Enter')
  const nav = page.getByRole('navigation', { name: 'Разделы' })
  await nav.getByRole('button', { name: 'Настройки', exact: true }).click()
  await page.getByText(`Тестовая сборка ${revision.slice(0, 7)}`, { exact: true }).waitFor()
  await page.waitForFunction(() => document.documentElement.dataset.posOffline === 'ready')
  await context.setOffline(true)
  const offlineAction = 'Подключите интернет. Сохранённые операции ждут отправки.'
  await page.getByText(offlineAction, { exact: true }).waitFor()
  await page.close()
  const restarted = await context.newPage()
  await restarted.goto(origin + '/pos')
  await restarted.getByRole('navigation', { name: 'Разделы' }).waitFor()
  const interfaceOnline = await restarted.evaluate(() => navigator.onLine)
  await restarted.getByText(interfaceOnline
    ? 'Оставьте кассу открытой и проверьте связь. Операции остаются на устройстве.'
    : offlineAction, { exact: true }).waitFor()
  await context.setOffline(false)

  const gallery = await context.request.get(origin + '/review')
  assert.equal(gallery.status(), 200)
  const manifestResponse = await context.request.get(origin + '/review/capture.json')
  assert.equal(manifestResponse.status(), 200)
  const manifest = await manifestResponse.json()
  assert.equal(manifest.revision, revision)
  assert.equal(manifest.platform, 'win32')
  const names = Object.keys(manifest.images).sort()
  assert.deepEqual(names, ['coffee.png', 'first-run.png', 'history.png', 'offline.png', 'phone.png', 'portrait.png', 'reports.png', 'windows.png'])
  const galleryHtml = await gallery.text()
  await Promise.all(names.map(async (name) => {
    assert.ok(galleryHtml.includes('/review/' + name), name + ' appears in the gallery')
    const image = await context.request.get(origin + '/review/' + name)
    assert.equal(image.status(), 200)
    assert.equal(image.headers()['content-type'], 'image/png')
    assert.equal(createHash('sha256').update(await image.body()).digest('hex'), manifest.images[name])
  }))
  console.log('PASS: protected review, exact revision, offline cold reopen and eight matching Windows captures')
} finally {
  await browser.close()
}
