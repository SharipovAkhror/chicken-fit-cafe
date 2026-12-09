/**
 * Интеграция: legacy-фикстура -> parseLegacy -> pos_apply_mutation на ЛОКАЛЬНОМ Postgres (после supabase/tests/run-local.sh).
 * Запуск: npm run test:pg (после supabase/tests/run-local.sh); в CI — job `migrations`.
 */
import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { parseLegacy } from '@/features/rescue/parse'
import { uuidv5 } from '@/domain/ids'
import menu from '@/content/menu.json'
import { buildFixture } from '../unit/fixtures'

const run = process.env.LOCAL_PG || process.env.npm_lifecycle_event === 'test:pg' ? describe : describe.skip
const recoveryFixture = process.env.ERP_RECOVERY_FIXTURE
const recoveryShifts = process.env.ERP_RECOVERY_SHIFTS
// локально — через sudo -u postgres (run-local.sh), в CI — по PGHOST/PGUSER/PGPASSWORD (сервис postgres)
function psql(sql: string) {
  const { PGHOST, PGHOSTADDR, PGSERVICE, PGDATABASE = 'cf_migration_test' } = process.env
  if (PGDATABASE !== 'cf_migration_test' || PGHOSTADDR || PGSERVICE ||
      (PGHOST && !['localhost', '127.0.0.1', '::1'].includes(PGHOST))) {
    throw new Error('Legacy integration tests require local PostgreSQL and the cf_migration_test database.')
  }
  const args = ['-X', '-q', '-t', '-A', '-v', 'ON_ERROR_STOP=1', '-d', PGDATABASE, '-f', '-']
  const options = { encoding: 'utf8' as const, input: sql }
  const output = PGHOST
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

  it.skipIf(!recoveryFixture)('rehearses a sanitized paid-order export and rolls back the local database', async () => {
    expect(process.env.PGHOST).toBe('127.0.0.1')
    expect(process.env.PGDATABASE).toBe('cf_migration_test')
    const fixture = JSON.parse(readFileSync(recoveryFixture!, 'utf8'))
    const shiftKeys = recoveryShifts ? JSON.parse(readFileSync(recoveryShifts, 'utf8')).keys : {}
    const { orders, shifts, report } = await parseLegacy({ ...fixture.keys, ...shiftKeys })
    const expectedTotal = fixture.orders.reduce((sum: number, order: { total: number }) => sum + Number(order.total), 0)
    expect(orders).toHaveLength(fixture.orders.length)
    expect(orders.length).toBeGreaterThan(0)
    expect(orders.reduce((sum, order) => sum + order.total, 0)).toBe(expectedTotal)
    for (const order of orders) {
      expect(order.paymentStatus).toBe('paid')
      expect(['completed', 'served']).toContain(order.status)
      expect(order.dataQuality).toContain('payment_timezone_inferred')
      expect(Date.parse(order.paidAt)).toBeGreaterThanOrEqual(Date.parse(order.createdAt) - 1000)
    }
    const businessDay = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Samarkand' })
    const byPaidDay: Record<string, { count: number; total: number }> = {}
    for (const order of orders) {
      const day = businessDay.format(new Date(order.paidAt))
      const entry = byPaidDay[day] ??= { count: 0, total: 0 }
      entry.count++
      entry.total += order.total
    }
    const encoded = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64')
    const batch = await Promise.all(orders.map(async (payload) => ({
      payload, mutationId: await uuidv5(`cf:rescue:order:${payload.legacyId}`),
    })))
    const lines = psql([
      'begin;',
      "select (public.pos_login('12345678','recovery-rehearsal')->>'token') as tok \\gset",
      `create temporary table rehearsal_orders as select value->'payload' as payload, (value->>'mutationId')::uuid as mutation_id
        from jsonb_array_elements(convert_from(decode('${encoded(batch)}','base64'),'UTF8')::jsonb);`,
      `create temporary table rehearsal_shifts as select value as payload
        from jsonb_array_elements(convert_from(decode('${encoded(shifts)}','base64'),'UTF8')::jsonb);`,
      "select count(*) from rehearsal_orders p join public.orders o on o.id = (p.payload->>'id')::uuid;",
      "create temporary table seeded_shifts as select public.pos_apply_mutation(:'tok', gen_random_uuid(), 'legacy.shift', payload) as result from rehearsal_shifts;",
      "create temporary table imported_orders as select public.pos_apply_mutation(:'tok', mutation_id, 'legacy.order', payload) as result from rehearsal_orders;",
      "select count(*) from imported_orders where result->'result'->>'skipped' is not null;",
      "select jsonb_build_object('orders',count(*),'total',sum(o.total_amount),'linkedShifts',count(o.shift_id)) from rehearsal_orders p join public.orders o on o.id = (p.payload->>'id')::uuid where o.payment_status='paid' and o.status in ('completed','served');",
      `select jsonb_object_agg(day, jsonb_build_object('count', receipts, 'total', total))
        from (select o.business_date as day, count(*) as receipts, sum(o.total_amount) as total
          from rehearsal_orders p join public.orders o on o.id = (p.payload->>'id')::uuid group by o.business_date) daily;`,
      `select jsonb_object_agg(day, jsonb_build_object('count', receipts, 'total', total))
        from (select (o.paid_at at time zone 'Asia/Samarkand')::date as day, count(*) as receipts, sum(o.total_amount) as total
          from rehearsal_orders p join public.orders o on o.id = (p.payload->>'id')::uuid group by 1) daily;`,
      "create temporary table replayed_orders as select public.pos_apply_mutation(:'tok', gen_random_uuid(), 'legacy.order', payload) as result from rehearsal_orders;",
      "select count(*) from replayed_orders where result->'result'->>'skipped' = 'exists';",
      "create temporary table retried_orders as select public.pos_apply_mutation(:'tok', mutation_id, 'legacy.order', payload) as result from rehearsal_orders;",
      "select count(*) from retried_orders where result->>'duplicate' = 'true';",
      'rollback;',
    ].join('\n'))
    expect(lines[0]).toBe('0')
    expect(lines[1]).toBe('0')
    expect(JSON.parse(lines[2])).toEqual({
      orders: orders.length, total: expectedTotal, linkedShifts: orders.filter((order) => order.shiftId).length,
    })
    expect(JSON.parse(lines[3])).toEqual(report.byDay)
    expect(JSON.parse(lines[4])).toEqual(byPaidDay)
    expect(Number(lines[5])).toBe(orders.length)
    expect(Number(lines[6])).toBe(orders.length)
    console.log(`Local recovery rehearsal: ${orders.length} receipts, ${expectedTotal} UZS, every repeat skipped, transaction rolled back.`)
  }, 120_000)
})
