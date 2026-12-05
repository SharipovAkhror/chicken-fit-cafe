import { parseArgs } from 'node:util'

const defaults = {
  clients: 2,
  hours: 6,
  days: 30,
  'poll-seconds': 15,
  'orders-per-day': 150,
  'changes-per-order': 6,
  'pull-kb': 3,
  'mutation-kb': 0.25,
  'menu-reads-per-day': 150,
  'menu-kb': 35,
}
const options = Object.fromEntries(Object.keys(defaults).map((key) => [key, { type: 'string' }]))
const { values } = parseArgs({ options: { ...options, help: { type: 'boolean' } } })

if (values.help) {
  console.log('node scripts/capacity.mjs [--parameter value]\nПараметры сценария и значения по умолчанию')
  for (const [key, value] of Object.entries(defaults)) console.log(`  --${key} ${value}`)
  process.exit(0)
}

function value(key, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const raw = values[key]
  const n = raw === undefined ? defaults[key] : Number(raw)
  if (raw?.trim() === '' || !Number.isFinite(n) || n < min || n > max) throw new Error(`Некорректный параметр --${key}`)
  return n
}

const clients = value('clients')
const days = value('days', 1, 31)
const hours = value('hours', 0, 24)
const scheduledPulls = Math.ceil(hours * 3600 / value('poll-seconds', 1)) * clients * days
const startupPulls = clients * days
const mutations = value('orders-per-day') * value('changes-per-order') * days
// Каждая правка может вызвать один pull у каждого клиента. Debounce и объединение уменьшают число вызовов.
const triggeredPulls = mutations * clients
const menuReads = value('menu-reads-per-day') * days
const dataApiKb = (scheduledPulls + startupPulls + triggeredPulls) * value('pull-kb') +
  mutations * value('mutation-kb') + menuReads * value('menu-kb')
const realtimeMessages = mutations * (clients + 1)
const dataApiGb = dataApiKb / 1_000_000

console.log(JSON.stringify({
  assumptions: 'Сценарная оценка. Для фактического потребления используйте Supabase Usage.',
  days,
  api: { scheduledPulls, startupPulls, triggeredPulls, mutations, menuReads },
  dataApi: { gb: Number(dataApiGb.toFixed(3)), supabaseFreeEgressGb: 5, percent: Number((dataApiGb / 5 * 100).toFixed(1)) },
  realtime: { messages: realtimeMessages, supabaseFreeMessages: 2_000_000, peakClients: clients, supabaseFreePeakClients: 200 },
}, null, 2))
