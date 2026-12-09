import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const inventory = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/u, ''))[0]?.inventory
assert.equal(inventory?.transaction_read_only, 'on', 'Expected a read-only audit result')
const md5 = (sql) => createHash('md5').update(sql).digest('hex')

for (const [version, alias, name] of [
  ['20261025000100', '20261025053223', 'pins_devices'],
  ['20261026000100', '20261026185803', 'session_revoke'],
  ['20261031000100', '20261031165259', 'line_sanity'],
]) {
  const rows = inventory.migration_history.filter((row) => [version, alias].includes(row.version))
  assert.equal(rows.length, 1, `Expected one history entry for ${name}`)
  assert.equal(rows[0].name, name)

  const path = new URL(`../supabase/migrations/${version}_${name}.sql`, import.meta.url)
  const local = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
  if (rows[0].sql_md5 !== md5(local)) {
    assert.equal(name, 'line_sanity', `SQL differs for ${name}`)
    const [first, second, ...rest] = local.split('\n')
    assert.ok(first.startsWith('-- ') && second.startsWith('-- '), 'Expected line_sanity header')
    const sql = rest.join('\n')
    assert.doesNotMatch(sql, /['"$]|--|\/\*/u, 'Refusing to ignore whitespace in literals or comments')
    assert.equal(rows[0].unquoted_sql_md5, md5(sql.replace(/\s+/gu, ' ').trim()), 'SQL differs for line_sanity')
  }
  console.log(`${name}: SQL matches, local ${version}, remote ${rows[0].version}`)
}
