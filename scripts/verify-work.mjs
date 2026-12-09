import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, statSync } from 'node:fs'

const root = new URL('../', import.meta.url)
const { repository, tasks } = JSON.parse(readFileSync(new URL('docs/backlog.json', root), 'utf8'))
assert.match(repository, /^[\w.-]+\/[\w.-]+$/, 'Укажите GitHub owner/repo')
assert.ok(Array.isArray(tasks) && tasks.length > 0, 'Очередь пуста')

const priorities = ['P0', 'P1', 'P2']
const states = ['open', 'active', 'blocked', 'verified']
const byId = new Map()
const issues = new Map()

for (const task of tasks) {
  const { id, issue, priority, state, title, criteria, needs = [], blocker, evidence } = task
  assert.match(id, /^CF-\d{3}$/, 'Неверный ID задачи')
  assert.ok(!byId.has(id), `Повтор задачи ${id}`)
  assert.ok(priorities.includes(priority) && states.includes(state), `${id}: приоритет или статус`)
  assert.ok(typeof title === 'string' && title.trim(), `${id}: требуется название`)
  assert.ok(typeof criteria === 'string' && criteria.trim(), `${id}: требуются критерии приёмки`)
  assert.ok(Array.isArray(needs) && new Set(needs).size === needs.length, `${id}: неверные зависимости`)
  if (state === 'blocked') {
    assert.ok(typeof blocker === 'string' && blocker.trim(), `${id}: укажите причину блокировки`)
  }
  if (state === 'verified') {
    assert.match(evidence ?? '', /^docs\/[\w/-]+\.md$/, `${id}: требуется файл доказательств в docs/`)
    assert.ok(statSync(new URL(evidence, root)).isFile(), `${id}: неверный путь к доказательствам`)
  }
  if (issue !== undefined) {
    assert.ok(Number.isSafeInteger(issue) && issue > 0, `${id}: неверный номер GitHub Issue`)
    assert.ok(!issues.has(issue), `Повтор GitHub Issue #${issue}`)
    issues.set(issue, task)
  }
  byId.set(id, task)
}

const visiting = new Set()
const visited = new Set()

function verifyDependencies(id) {
  assert.ok(!visiting.has(id), `Цикл зависимостей у ${id}`)
  if (visited.has(id)) return
  const task = byId.get(id)
  visiting.add(id)
  for (const need of task.needs ?? []) {
    assert.ok(byId.has(need), `${id}: неизвестная зависимость ${need}`)
    if (task.state === 'verified') {
      assert.equal(byId.get(need).state, 'verified', `${id}: ещё нужна проверка ${need}`)
    }
    verifyDependencies(need)
  }
  visiting.delete(id)
  visited.add(id)
}

for (const id of byId.keys()) verifyDependencies(id)

if (process.argv.includes('--github')) {
  const result = spawnSync('gh', [
    'api', '--paginate', `repos/${repository}/issues?state=open&per_page=100`,
    '--jq', '.[] | select(.pull_request == null) | .number',
  ], { encoding: 'utf8' })
  if (result.error) throw result.error
  assert.equal(result.status, 0, result.stderr.trim() || 'Не удалось прочитать GitHub Issues')

  const actual = result.stdout.trim().split(/\s+/).filter(Boolean).map(Number).sort((a, b) => a - b)
  const expected = [...issues.values()].filter(({ state }) => state !== 'verified')
    .map(({ issue }) => issue).sort((a, b) => a - b)
  assert.deepEqual(actual, expected, 'Открытые Issues и очередь разошлись')
  console.log(`GitHub: совпадают все ${actual.length} открытых Issues`)
}

console.log(`Очередь: ${byId.size} задач, зависимости и ссылки доказательств проверены`)
