import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'

const inventory = JSON.parse(readFileSync(0, 'utf8').replace(/^\uFEFF/u, ''))[0]?.inventory
assert.equal(inventory?.transaction_read_only, 'on', 'Expected a read-only audit result')
assert.ok(Array.isArray(inventory.migration_history), 'Expected migration history')
const md5 = (sql) => createHash('md5').update(sql).digest('hex')
const versionAliases = new Map()

for (const [version, alias, name] of [
  ['20261025000100', '20261025053223', 'pins_devices'],
  ['20261026000100', '20261026185803', 'session_revoke'],
  ['20261031000100', '20261031165259', 'line_sanity'],
]) {
  const rows = inventory.migration_history.filter((row) => [version, alias].includes(row.version))
  assert.equal(rows.length, 1, `Expected one history entry for ${name}`)
  assert.equal(rows[0].name, name)
  versionAliases.set(rows[0].version, version)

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

const directory = new URL('../supabase/migrations/', import.meta.url)
const filesByVersion = new Map()
for (const file of readdirSync(directory).filter((name) => name.endsWith('.sql')).sort()) {
  const match = /^(\d{14})_(.+)\.sql$/u.exec(file)
  assert.ok(match, `Unexpected migration filename: ${file}`)
  assert.ok(!filesByVersion.has(match[1]), `Duplicate local migration version: ${match[1]}`)
  filesByVersion.set(match[1], { file, name: match[2] })
}

const applied = new Set()
for (const row of inventory.migration_history) {
  const version = versionAliases.get(row.version) ?? row.version
  const local = filesByVersion.get(version)
  assert.ok(local, `Remote migration missing locally: ${row.version}`)
  assert.equal(row.name, local.name, `Migration name differs: ${row.version}`)
  assert.ok(!applied.has(version), `Duplicate applied migration: ${version}`)
  applied.add(version)
}

const pending = [...filesByVersion].filter(([version]) => !applied.has(version))
console.log(`Applied: ${applied.size}; pending in this checkout: ${pending.length}`)
for (const [, { file }] of pending) console.log(file)
