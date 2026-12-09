import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { chromium } from 'playwright'

const base = new URL(process.env.BASE ?? 'http://127.0.0.1:3100')
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname), 'Use the local ERP preview')
const pin = process.env.ERP_TEST_PIN ?? '12345678'
const output = 'test-results/pos-layout'
mkdirSync(output, { recursive: true })
const browser = await chromium.launch({ executablePath: process.env.CHROME })

async function assertWithinViewport(locator, width, height) {
  const box = await locator.boundingBox()
  assert.ok(box && box.width > 0 && box.height > 0)
  assert.ok(box.x >= 0 && box.x + box.width <= width + 1, 'Horizontal overflow')
  assert.ok(box.y >= 0 && box.y + box.height <= height + 1, 'Vertical overflow')
  return box
}

function luminance(color) {
  const channels = color.match(/[0-9.]+/g).slice(0, 3).map((value) => {
    const n = Number(value) / 255
    return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4
  })
  return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
}

try {
  for (const viewport of [
    { width: 390, height: 844 },
    { width: 720, height: 1280 },
    { width: 1080, height: 1920 },
    { width: 1366, height: 768 },
  ]) {
    const name = `${viewport.width}x${viewport.height}`
    const desktop = viewport.width >= 720
    const context = await browser.newContext({ viewport, reducedMotion: 'reduce' })
    await context.route('**/*', (route) => {
      return base.origin === new URL(route.request().url()).origin ? route.continue() : route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(12_000)
    const errors = []
    page.on('pageerror', (err) => errors.push(String(err)))
    await page.clock.setFixedTime(new Date('2026-11-29T12:00:00Z'))
    await page.goto(new URL('/pos', base).href)
    await page.getByLabel('PIN сотрудника').waitFor()
    assert.equal(await page.locator('link[rel=icon]').getAttribute('href'), '/pos-mark.svg')
    await page.screenshot({ path: `${output}/${name}-login.png` })
    for (const digit of pin) await page.getByRole('button', { name: digit, exact: true }).click()
    await page.getByRole('button', { name: 'Войти' }).click()
    const nav = page.locator(desktop ? '.app-rail' : '.bottom-nav')
    await nav.waitFor()
    const currentTab = nav.getByRole('button', { name: 'Столы', exact: true })
    await nav.getByRole('button', { name: 'Кухня', exact: true }).waitFor()
    for (const button of await nav.getByRole('button').all()) {
      const box = await assertWithinViewport(button, viewport.width, viewport.height)
      assert.ok(box.width >= 44 && box.height >= 44, 'Navigation target is smaller than 44px')
    }
    const colors = await currentTab.evaluate((button) => {
      const style = getComputedStyle(button)
      return [style.color, style.backgroundColor]
    })
    const lightness = colors.map(luminance).sort((a, b) => b - a)
    assert.ok((lightness[0] + 0.05) / (lightness[1] + 0.05) >= 4.5, 'Active navigation below AA contrast')

    const clock = page.locator('.page-head .pos-clock time')
    await clock.filter({ hasText: '17:00:00' }).waitFor()
    await page.clock.setFixedTime(new Date('2026-11-29T12:00:01Z'))
    await clock.filter({ hasText: '17:00:01' }).waitFor()
    await assertWithinViewport(clock, viewport.width, viewport.height)
    if (desktop && viewport.height > viewport.width) {
      const columns = await page.locator('.tgrid:not(.tgrid-wide)').first().evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
      assert.equal(columns, 3, 'Use balanced table rows on a portrait display')
    }
    await page.screenshot({ path: `${output}/${name}-tables.png` })
    await page.getByRole('button', { name: /^Стол 1,/ }).click()
    const search = page.getByRole('textbox', { name: 'Поиск блюда' })
    const searchBox = await assertWithinViewport(search, viewport.width, viewport.height)
    assert.ok(searchBox.width >= 130, 'Search field must have room for its label')
    await assertWithinViewport(clock, viewport.width, viewport.height)
    const grid = await assertWithinViewport(page.locator('.pgrid'), viewport.width, viewport.height)
    if (desktop) {
      const columns = await page.locator('.pgrid').evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(' ').length)
      assert.ok(columns >= 2, 'The product grid should fit at least two columns')
      const ticket = await assertWithinViewport(page.locator('.order-workspace > .ticket'), viewport.width, viewport.height)
      if (viewport.height > viewport.width) {
        assert.ok(grid.y + grid.height <= ticket.y + 1, 'The portrait menu must sit above the current order')
        const actions = page.getByRole('complementary', { name: 'Текущий заказ' })
        await assertWithinViewport(actions.getByRole('button', { name: /^Оплатить/ }), viewport.width, viewport.height)
        await assertWithinViewport(actions.getByRole('button', { name: 'Распечатать счёт' }), viewport.width, viewport.height)
        await assertWithinViewport(page.getByRole('tab', { name: /Напитки/ }), viewport.width, viewport.height)
      } else {
        assert.ok(grid.x + grid.width <= ticket.x + 1, 'The landscape menu must sit beside the current order')
      }
      const fullscreen = page.getByRole('button', { name: 'На весь экран' })
      await fullscreen.click()
      await page.getByRole('button', { name: 'Выйти из полноэкранного режима' }).waitFor()
      assert.ok(await page.evaluate(() => !!document.fullscreenElement))
      await assertWithinViewport(clock, viewport.width, viewport.height)
      await page.getByRole('button', { name: 'Выйти из полноэкранного режима' }).click()
      await fullscreen.waitFor()
    } else {
      await assertWithinViewport(page.getByRole('button', { name: /^Заказ · / }), viewport.width, viewport.height)
    }
    await page.screenshot({ path: `${output}/${name}-order.png` })
    assert.deepEqual(errors, [])
    console.log(`PASS ${name} navigation, clock and order layout`)
    await context.close()
  }
} finally {
  await browser.close()
}
