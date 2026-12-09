import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'

function amount(value, key, missing) {
  if (value == null) {
    missing.add(key)
    return 0
  }
  if (!Number.isFinite(value) || value < 0) throw new Error(`${key}: expected a non-negative number or null`)
  return value
}

function expense(quantity, rate, divisor, quantityKey, rateKey, missing) {
  const used = amount(quantity, quantityKey, missing)
  return used === 0 ? 0 : used * amount(rate, rateKey, missing) / divisor
}

function describe(value, key, missing) {
  if (typeof value !== 'string' || !value.trim()) missing.add(key)
}

export function costCoffee({ rates, shift, recipes }) {
  if (!rates || !shift || !Array.isArray(recipes) || !recipes.length) throw new Error('Provide rates, shift and recipes.')
  const shiftMissing = new Set()
  const cups = amount(shift.cupsPrepared, 'shift.cupsPrepared', shiftMissing)
  if (shift.cupsPrepared != null && (!Number.isInteger(cups) || cups === 0)) throw new Error('shift.cupsPrepared: expected a positive integer')
  const shiftCost = expense(shift.energyKwh, rates.electricityUzsPerKwh, 1, 'shift.energyKwh', 'rates.electricityUzsPerKwh', shiftMissing)
    + expense(shift.rinseWaterLiters, rates.waterUzsPerLiter, 1, 'shift.rinseWaterLiters', 'rates.waterUzsPerLiter', shiftMissing)
    + amount(shift.cleaningUzs, 'shift.cleaningUzs', shiftMissing)
  const overheadUzs = shiftMissing.size ? null : Math.round(shiftCost / cups)
  const seen = new Set()
  return {
    overheadUzs,
    shiftMissing: [...shiftMissing],
    recipes: recipes.map((recipe) => {
      const { productId, size } = recipe
      const id = JSON.stringify([productId, size])
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(productId ?? '') || !/^[A-Z0-9]{1,8}$/.test(size ?? '') || seen.has(id)) {
        throw new Error('Each recipe must have a unique productId and size.')
      }
      seen.add(id)
      const missing = new Set()
      const price = amount(recipe.priceUzs, 'priceUzs', missing)
      if (recipe.priceUzs != null && !Number.isInteger(price)) throw new Error('priceUzs: expected whole UZS')
      describe(recipe.version, 'version', missing)
      describe(recipe.machineProgram, 'machineProgram', missing)
      const direct = expense(recipe.beansGrams, rates.beansUzsPerKg, 1000, 'beansGrams', 'rates.beansUzsPerKg', missing)
        + expense(recipe.milkMl, rates.milkUzsPerLiter, 1000, 'milkMl', 'rates.milkUzsPerLiter', missing)
        + expense(recipe.waterMl, rates.waterUzsPerLiter, 1000, 'waterMl', 'rates.waterUzsPerLiter', missing)
        + expense(recipe.iceGrams, rates.iceUzsPerKg, 1000, 'iceGrams', 'rates.iceUzsPerKg', missing)
        + amount(recipe.packagingUzs, 'packagingUzs', missing)
      const directUzs = missing.size ? null : Math.round(direct)
      const totalUzs = directUzs === null || overheadUzs === null ? null : directUzs + overheadUzs
      return { productId, size, priceUzs: recipe.priceUzs ?? null, directUzs, totalUzs, contributionUzs: totalUzs === null ? null : price - totalUzs, missing: [...missing] }
    }),
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (process.argv.length !== 3) throw new Error('Usage: node scripts/coffee-cost.mjs INPUT.json')
    const input = JSON.parse(await readFile(process.argv[2], 'utf8'))
    console.log(JSON.stringify(costCoffee(input), null, 2))
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
