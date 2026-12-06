import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const documents = ['README.md', 'docs/brandbook.md', 'docs/menu-photo-workflow.md', 'public/menu/README.md']
let links = 0
for (const name of documents) {
  const file = new URL(name, root)
  const contents = readFileSync(file, 'utf8')
  for (const [, href] of contents.matchAll(/\]\(([^\s)]+)\)/g)) {
    if (/^(?:[a-z]+:|#)/i.test(href)) continue
    const path = new URL(href.split('#')[0], file)
    assert.ok(existsSync(path), `${name} → ${href}`)
    links++
  }
}

const css = readFileSync(new URL('features/ui/brand-tokens.css', root), 'utf8')
const book = readFileSync(new URL('docs/brandbook.md', root), 'utf8')
const tokens = new Map([...css.matchAll(/--cf-color-([a-z]+):\s*(#[\da-f]{6});/gi)]
  .map(([, token, value]) => [token, value.toUpperCase()]))
for (const token of ['pastry', 'graphite', 'terracotta', 'olive']) {
  const value = tokens.get(token)
  assert.ok(value && book.includes(`\`${value}\``), `Document --cf-color-${token}`)
}

function luminance(hex) {
  return [1, 3, 5].reduce((sum, offset, index) => {
    const channel = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255
    const linear = channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4
    return sum + linear * [0.2126, 0.7152, 0.0722][index]
  }, 0)
}

function contrast(first, second) {
  const a = luminance(tokens.get(first))
  const b = luminance(tokens.get(second))
  return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)
}

const graphite = contrast('graphite', 'pastry')
const terracotta = contrast('terracotta', 'pastry')
assert.ok(graphite >= 4.5, 'Graphite on pastry must pass normal text contrast')
assert.ok(book.includes(`${terracotta.toFixed(2).replace('.', ',')}:1`), 'Update the terracotta contrast in the book')
console.log(`Brandbook: ${links} local links, all four color tokens, graphite ${graphite.toFixed(2)}:1, terracotta ${terracotta.toFixed(2)}:1.`)
