import { access, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'
import { readPublicMenu } from './audit-catalog.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const preview = join(process.env.LOCALAPPDATA ?? '', 'ChickenFitPreview')
const snapshotPath = join(preview, 'public-menu-verified.json')
const password = (await readFile(join(preview, 'postgres-password.txt'), 'utf8')).trim()
const db = new Client({ host: '127.0.0.1', port: 55432, user: 'postgres', database: 'cf_preview', password, connectionTimeoutMillis: 2000 })
const int = (value) => Number.isInteger(value) ? value : null
const text = (value) => typeof value === 'string' && value.trim() ? value.trim() : null
const id = (value) => typeof value === 'string' && /^[a-z0-9_-]{1,64}$/i.test(value)

await db.connect()
try {
  if (!(await db.query("select 1 from local_preview.applied where file = 'preview-catalog-v1'")).rowCount) {
    throw new Error('Сначала запустите локальную кассу.')
  }
  const snapshot = await readPublicMenu()
  const { capturedAt, categories, items } = snapshot
  if (!Number.isFinite(Date.parse(capturedAt)) || !Array.isArray(categories) || !categories.length || !Array.isArray(items) || !items.length ||
      categories.some((c) => !id(c.id) || !text(c.title_ru)) || items.some((p) => !id(p.id) || !text(p.name_ru) || int(p.price) == null || p.price < 0)) {
    throw new Error('Публичный каталог имеет неожиданный формат.')
  }
  const known = new Set(categories.map((c) => c.id))
  const publicItems = items.filter((p) => known.has(p.category_id))
  const unique = new Set(publicItems.map((p) => p.id))
  if (!publicItems.length || unique.size !== publicItems.length) throw new Error('В публичном каталоге отсутствуют корректные позиции.')
  const catalog = JSON.parse(await readFile(join(root, 'content', 'menu.json'), 'utf8'))
  const seedImages = new Map(catalog.categories.flatMap((c) => c.items.map((p) => [p.id, p.image])))
  let applied = 0
  await db.query('begin')
  await db.query('lock table public.menu_items in share row exclusive mode')
  await db.query('create table if not exists local_preview.public_catalog_items (id text primary key)')
  const edited = new Set((await db.query('select distinct menu_item_id from public.menu_item_history')).rows.map((r) => r.menu_item_id))
  const mirrored = (await db.query('select id from local_preview.public_catalog_items')).rows.map((r) => r.id)
  for (const category of categories) {
    await db.query(`insert into public.categories(id,title_ru,title_uz,title_en,sort_order,updated_at)
      values ($1,$2,$3,$4,$5,clock_timestamp()) on conflict (id) do update set
      title_ru=excluded.title_ru,title_uz=excluded.title_uz,title_en=excluded.title_en,sort_order=excluded.sort_order,updated_at=excluded.updated_at`,
    [category.id, text(category.title_ru), text(category.title_uz), text(category.title_en), int(category.sort_order) ?? 0])
  }
  for (const product of publicItems) {
    if (edited.has(product.id)) continue
    const fallbackImage = seedImages.get(product.id) ?? ''
    const path = /^\/menu\/[a-z0-9_.-]+$/i.test(product.image_url ?? '') ? product.image_url : fallbackImage
    const image = path && await access(join(root, 'public', path)).then(() => true, () => false) ? path : ''
    const pricePerKg = product.price_per_kg > 0 ? int(product.price_per_kg) : null
    await db.query(`insert into public.menu_items(id,category_id,name_ru,name_uz,name_en,description_ru,price,price_per_kg,unit,
        image_url,available,weight,kcal,sort_order,updated_at)
      values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,clock_timestamp())
      on conflict (id) do update set category_id=excluded.category_id,name_ru=excluded.name_ru,name_uz=excluded.name_uz,
        name_en=excluded.name_en,description_ru=excluded.description_ru,price=excluded.price,price_per_kg=excluded.price_per_kg,
        unit=case when menu_items.kind is null then excluded.unit else menu_items.unit end,
        image_url=excluded.image_url,available=excluded.available,weight=excluded.weight,kcal=excluded.kcal,
        sort_order=excluded.sort_order,needs_review=false,updated_at=excluded.updated_at`,
    [product.id, product.category_id, text(product.name_ru), text(product.name_uz), text(product.name_en),
      text(product.description_ru), product.price, pricePerKg, product.unit === 'kg' ? 'kg' : 'portion', image, product.available !== false,
      int(product.weight), int(product.kcal), int(product.sort_order) ?? 0])
    await db.query('insert into local_preview.public_catalog_items(id) values ($1) on conflict do nothing', [product.id])
    applied++
  }
  // The base migration fixture contains two older example rows outside the Git catalog.
  const fixtureIds = ['strips-5', 'tea'].filter((value) => !seedImages.has(value))
  const noLongerPublic = [...new Set([...fixtureIds, ...mirrored])].filter((value) => !unique.has(value) && !edited.has(value))
  await db.query(`update public.menu_items set available=false,needs_review=true,updated_at=clock_timestamp()
    where id=any($1::text[]) and not needs_review`, [noLongerPublic])
  await db.query('commit')
  await writeFile(snapshotPath, JSON.stringify(snapshot, null, 2) + '\n', 'utf8')
  const visible = await db.query(`select count(*)::integer as visible,
    count(*) filter (where m.available)::integer as available from public.menu_items m
    join public.categories c on c.id=m.category_id where c.is_active and not m.is_deleted and not m.needs_review`)
  console.log(JSON.stringify({ capturedAt, publicItems: publicItems.length, applied, keptLocalEdits: publicItems.length - applied, ...visible.rows[0] }, null, 2))
} catch (error) {
  await db.query('rollback')
  throw error
} finally {
  await db.end()
}
