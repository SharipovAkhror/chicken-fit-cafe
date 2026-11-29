/**
 * Интеграция: legacy-фикстура -> parseLegacy -> pos_apply_mutation на ЛОКАЛЬНОМ Postgres (после supabase/tests/run-local.sh).
 * Запуск: npm run test:pg (после supabase/tests/run-local.sh); в CI — job `migrations`.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { parseLegacy } from '@/features/rescue/parse'
import { uuidv5 } from '@/domain/ids'
import menu from '@/content/menu.json'
import { buildFixture } from '../unit/fixtures'

const run = process.env.LOCAL_PG ? describe : describe.skip
// локально — через sudo -u postgres (run-local.sh), в CI — по PGHOST/PGUSER/PGPASSWORD (сервис postgres)
const PSQL_ARGS = ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-d', process.env.PGDATABASE ?? 'cf_migration_test']
function psql(sql: string) {
  const args = [...PSQL_ARGS, '-f', '-']
  const options = { encoding: 'utf8' as const, input: sql }
  const output = process.env.PGHOST
    ? execFileSync('psql', args, options)
    : execFileSync('sudo', ['-u', 'postgres', 'psql', ...args], options)
  return output.trim().split(/\r?\n/u)
}

run('legacy import on local Postgres', () => {
  it('все legacy-мутации применяются, повторно — без дублей, сверка по дням совпадает', async () => {
    const p = await parseLegacy(buildFixture(), { baseMenu: menu as never, deviceId: 'pg-test', now: new Date('2026-10-04T04:00:00Z') })
    const lines = [`select (public.pos_login('12345678','pg-test')->>'token') as tok \\gset`]
    const add = async (kind: string, key: string, payload: unknown) =>
      lines.push(`select public.pos_apply_mutation(:'tok', '${await uuidv5('it:' + kind + key)}', '${kind}', $j$${JSON.stringify(payload)}$j$::jsonb) is not null;`)
    for (const s of p.shifts) await add('legacy.shift', s.legacyId, s)
    for (const m of p.menu) await add('legacy.menu', m.id, m)
    for (const o of p.orders) await add('legacy.order', o.legacyId, o)
    const verification = "select public.rescue_verify(:'tok');"
    const before = JSON.parse(psql(`${lines[0]}\n${verification}\n`).at(-1)!)
    const verify = JSON.parse(psql([...lines, verification, ''].join('\n')).at(-1)!)
    expect(verify.orders - before.orders).toBe(p.orders.length)
    expect(verify.shifts - before.shifts).toBe(p.shifts.length)
    for (const [day, v] of Object.entries(p.report.byDay)) {
      const b = before.orders_by_day[day] ?? { count: 0, total: 0 }
      const draft = p.orders.filter((o) => o.dataQuality?.includes('legacy_draft') && o.createdAt.startsWith(day))
      expect(verify.orders_by_day[day].count - b.count - draft.length).toBe(v.count)
      expect(verify.orders_by_day[day].total - b.total - draft.reduce((s, o) => s + o.total, 0)).toBe(v.total)
    }

    // Новые mutation id проверяют дедупликацию по идентификатору заказа старой кассы.
    const duplicates = p.orders.slice(0, 50).map((o) =>
      `select public.pos_apply_mutation(:'tok', gen_random_uuid(), 'legacy.order', $j$${JSON.stringify(o)}$j$::jsonb)->'result'->>'skipped';`)
    const out2 = psql([lines[0], ...duplicates, verification, ''].join('\n'))
    expect(out2.slice(0, 50).every((l) => l === 'exists')).toBe(true)
    expect(JSON.parse(out2[out2.length - 1]).orders).toBe(verify.orders)
  }, 120_000)
})
