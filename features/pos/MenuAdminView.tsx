'use client'
/**
 * Конструктор меню. Админ: «Добавить блюдо» · нажать на блюдо — изменить · внутри — «Убрать из меню» (с подтверждением).
 * Кассир: только «В продаже» ↔ стоп-лист (переключатель). Сверху — сводка (всего, в продаже, стоп-лист, категорий),
 * плитки сводки работают как фильтр. Фото — по желанию, в «Дополнительно». Столы и печать — в «Настройках».
 */
import { useLiveQuery } from 'dexie-react-hooks'
import { useEffect, useRef, useState } from 'react'
import { Ban, BookOpen, Camera, CheckCircle2, ChevronRight, Image as ImageIcon, ImageOff, Layers, Loader2, Pencil, Plus, Search, Trash2, UtensilsCrossed, X } from 'lucide-react'
import { useRuntime, useSyncState } from '@/features/app/runtime'
import type { MenuItemRow, OutboxRow } from '@/data/local-db'
import { catalogAckKey } from '@/data/outbox'
import { formatUZS } from '@/domain/money'
import { uuidv4, uuidv5 } from '@/domain/ids'
import { KIND_HINT, KIND_LABEL, kindOf, optionsOf, parseList, pricePerKgOf, stationOf, type PricedVariant, type ProductKind } from '@/domain/product'
import { NAME_MAX, normalizeName, validateProduct, type ProductErrors } from '@/domain/product-form'
import { uploadMenuPhoto } from '@/data/online'
import { Modal } from './common'
import { saveMenuItem, stageMenuItem, updateMenuItem } from './actions'
import { TypeIndicator } from './ProductCard'
import { MenuPhoto } from './MenuPhoto'
import { compressPhoto, type CompressedPhoto } from './photo'
import menuJson from '@/content/menu.json'

const JSON_TITLES: Record<string, string> = Object.fromEntries((menuJson as unknown as { categories: Array<{ id: string; title: { ru: string } }> }).categories.map((c) => [c.id, c.title.ru]))

/** canEdit — админ и кассир (добавить/изменить/фото); isAdmin — только админ (убрать из меню, скрытые позиции). */
export function MenuAdminView({ isAdmin = false, canEdit = isAdmin }: { isAdmin?: boolean; canEdit?: boolean }) {
  const { db, session } = useRuntime()
  const menuRows = useLiveQuery(() => db.menu.toArray(), [db])
  const categoryRows = useLiveQuery(() => db.categories.toArray(), [db])
  const items = menuRows ?? []
  const cats = categoryRows ?? []
  const sync = useSyncState()
  const [form, setForm] = useState<{ published: MenuItemRow | null; draft?: OutboxRow['catalogDraft'] } | null>(null)
  const [submitted, setSubmitted] = useState<{ itemId: string; mutationId: string } | null>(null)
  const drafts = useLiveQuery(() => db.outbox.filter((entry) => entry.kind === 'menu.upsert' && !!entry.catalogDraft).toArray(), [db])
  const accepted = useLiveQuery(async () => submitted
    ? (await db.kv.get(catalogAckKey(submitted.itemId)))?.value === submitted.mutationId : false, [db, submitted])
  const submittedDraft = submitted && drafts?.find((entry) => entry.mutationId === submitted.mutationId)
  const openForm = (published: MenuItemRow | null, draft?: OutboxRow['catalogDraft']) => {
    setSubmitted(null)
    setForm({ published, draft })
  }
  const [q, setQ] = useState('')
  const [catF, setCatF] = useState<string | null>(null)
  const [stopOnly, setStopOnly] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const catalogPending = !menuRows || !categoryRows || (items.length === 0 && sync.configured && !sync.lastSyncAt)
  const save = async (m: MenuItemRow, patch: Partial<MenuItemRow>) => {
    setError(null)
    try {
      await updateMenuItem(db, m.id, patch)
      return true
    } catch {
      setError('Не удалось сохранить изменение. Повторите попытку.')
      return false
    }
  }
  const review = items.filter((i) => i.needsReview && !i.isDeleted)
  const archived = items.filter((i) => i.isDeleted)
  const needle = q.trim().toLowerCase()
  const visible = items.filter((i) => !i.needsReview && !i.isDeleted)
  const active = visible.filter((i) => (!needle || i.nameRu.toLowerCase().includes(needle)) && (!catF || i.categoryId === catF) && (!stopOnly || !i.available)).sort((a, b) => a.sortOrder - b.sortOrder)
  const catTitle = (g: string | null) => cats.find((c) => c.id === g)?.titleRu ?? (g ? JSON_TITLES[g] ?? g : 'Без категории')
  const catList = [
    ...[...cats].sort((a, b) => a.sortOrder - b.sortOrder).map((c) => ({ id: c.id, title: c.titleRu })),
    ...Object.entries(JSON_TITLES).filter(([id]) => !cats.some((c) => c.id === id)).map(([id, title]) => ({ id, title })),
  ]
  const groups = catList.map((c) => c.id).filter((id) => active.some((i) => i.categoryId === id))
  for (const i of active) if (!groups.includes(i.categoryId as string)) groups.push(i.categoryId as string)
  const stopCount = visible.filter((i) => !i.available).length
  return (
    <div className="page grid gap-4" style={{ maxWidth: 1040, gridTemplateColumns: 'minmax(0, 1fr)' }}>
      {catalogPending ? <p className="muted" role="status">
        {sync.online && !sync.lastError ? 'Загружаем меню…' : 'Каталог пока недоступен. Касса получит его после восстановления связи.'}
      </p> : <div className="menu-stats" aria-label="Сводка по меню">
        <button type="button" className="mstat" aria-pressed={!stopOnly && !catF} onClick={() => { setStopOnly(false); setCatF(null) }}>
          <span className="kpi-ico" data-tone="brand"><BookOpen size={18} aria-hidden /></span><span><b>{visible.length}</b><span className="mstat-l">блюд в меню</span></span>
        </button>
        <div className="mstat"><span className="kpi-ico" data-tone="success"><CheckCircle2 size={18} aria-hidden /></span><span><b>{visible.length - stopCount}</b><span className="mstat-l">в продаже</span></span></div>
        <button type="button" className="mstat" aria-pressed={stopOnly} onClick={() => setStopOnly(!stopOnly)} aria-label={`Стоп-лист: ${stopCount}. Показать только их`}>
          <span className="kpi-ico" data-tone="warning"><Ban size={18} aria-hidden /></span><span><b>{stopCount}</b><span className="mstat-l">в стоп-листе</span></span>
        </button>
        <div className="mstat"><span className="kpi-ico" data-tone="accent"><Layers size={18} aria-hidden /></span><span><b>{new Set(visible.map((i) => i.categoryId)).size}</b><span className="mstat-l">категорий</span></span></div>
      </div>}
      {error && <p className="banner banner-danger" role="alert">{error}</p>}
      <div className="flex gap-2 flex-wrap items-center">
        <label className="search flex-1" style={{ minWidth: 180, maxWidth: 360 }}>
          <Search size={18} aria-hidden />
          <input className="input" placeholder="Найти блюдо" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск по меню" />
        </label>
        <span className="flex-1" />
        {canEdit && <button className="btn btn-lg btn-primary menu-add" onClick={() => openForm(null)}><Plus size={20} />Добавить блюдо</button>}
      </div>
      {canEdit && !!drafts?.length && (
        <section className="panel p-3 grid gap-2" aria-label="Черновики каталога">
          {drafts.map((entry) => entry.catalogDraft && (
            <div key={entry.mutationId} className="flex flex-wrap gap-2 items-center">
              <button className="btn" onClick={() => openForm(items.find((i) => i.id === entry.entityId) ?? null, entry.catalogDraft)}>
                Продолжить черновик «{entry.catalogDraft.item.nameRu}»
              </button>
              <span>{entry.blocked ? `Сохранение остановлено. ${catalogError(entry)}` : 'Ожидает подтверждения сервера'}</span>
            </div>
          ))}
        </section>
      )}
      <div className="cat-wrap" role="tablist" aria-label="Фильтр по категории">
        <button role="tab" className="cat-chip" aria-selected={!catF} onClick={() => setCatF(null)}>Все</button>
        {catList.filter((c) => visible.some((i) => i.categoryId === c.id)).map((c) => (
          <button key={c.id} role="tab" className="cat-chip" aria-selected={catF === c.id} onClick={() => setCatF(c.id)}>{c.title}</button>
        ))}
      </div>
      {!canEdit && <p className="muted text-sm">Выключите «В продаже», если блюдо закончилось — касса покажет его как «Нет в наличии».</p>}
      {groups.map((g) => (
        <section key={g ?? 'none'} className="panel overflow-hidden">
          <h3 className="list-head">{catTitle(g)}</h3>
          {active.filter((i) => i.categoryId === g).map((m) => {
            const k = kindOf(m)
            const price = k === 'weighted' ? `${formatUZS(pricePerKgOf(m))} / кг` : formatUZS(m.price)
            return (
              <div key={m.id} className="mrow" data-off={!m.available || undefined}>
                <button className="mrow-main" onClick={() => canEdit && openForm(m, drafts?.find((entry) => entry.entityId === m.id)?.catalogDraft)} aria-label={canEdit ? `Изменить ${m.nameRu}` : m.nameRu} disabled={!canEdit}>
                  <MenuPhoto src={m.imageUrl} alt="" className="mrow-img" loading="lazy"
                    fallback={<span className="mrow-img mrow-ph" aria-hidden><UtensilsCrossed size={18} /></span>} />
                  <span className="min-w-0 flex-1">
                    <span className="mrow-name">{m.nameRu}</span>
                    <TypeIndicator item={m} reserve={false} />
                  </span>
                  <span className="mrow-price">{price}</span>
                  {canEdit && <span className="mrow-edit" aria-hidden><Pencil size={14} /><span>Изменить</span><ChevronRight size={16} /></span>}
                </button>
                <label className="switch" title={m.available ? 'В продаже' : 'Стоп-лист'}>
                  <input type="checkbox" role="switch" checked={m.available} aria-label={`В продаже: ${m.nameRu}`} onChange={() => void save(m, { available: !m.available })} />
                  <span aria-hidden />
                </label>
              </div>
            )
          })}
        </section>
      ))}
      {!catalogPending && active.length === 0 && (
        <div className="empty-card"><span className="empty-ico"><Search size={22} aria-hidden /></span><span><b>{stopOnly ? 'В стоп-листе пусто — всё в продаже' : 'Ничего не найдено'}</b>
          <span className="block muted text-sm">{stopOnly ? 'Нажмите «блюд в меню», чтобы увидеть всё' : 'Проверьте название или выберите «Все»'}</span></span></div>
      )}
      {review.length > 0 && isAdmin && (
        <details className="panel p-3">
          <summary className="font-bold cursor-pointer">Позиции на проверке ({review.length})</summary>
          {review.map((m) => (
            <div key={m.id} className="flex items-center gap-2 py-1" style={{ borderTop: '1px solid var(--border)' }}>
              <span className="flex-1">{m.nameRu} · {formatUZS(m.price)}</span>
              <button className="btn" onClick={() => save(m, { needsReview: false, available: true })}>Вернуть</button>
              <button className="btn btn-ghost" onClick={() => void save(m, { isDeleted: true, needsReview: false })}>В архив</button>
            </div>
          ))}
        </details>
      )}
      {archived.length > 0 && isAdmin && (
        <details className="panel p-3">
          <summary className="font-bold cursor-pointer">Архив блюд ({archived.length})</summary>
          {archived.map((m) => (
            <div key={m.id} className="flex items-center gap-2 py-1" style={{ borderTop: '1px solid var(--border)' }}>
              <span className="flex-1">{m.nameRu} · {formatUZS(m.price)}</span>
              <button className="btn" onClick={() => void save(m, { isDeleted: false, needsReview: false, available: false })}>Вернуть в стоп-лист</button>
            </div>
          ))}
        </details>
      )}
      {accepted && <p role="status" className="banner banner-success">Сервер принял сохранение. Видимое меню обновляется при синхронизации.</p>}
      {form && !accepted && (
        <ItemForm item={form.draft?.item ?? form.published} cats={form.draft?.item.categoryId && !catList.some((category) => category.id === form.draft?.item.categoryId)
          ? [...catList, { id: form.draft.item.categoryId, title: form.draft.categoryTitle }] : catList}
          existing={items} token={session?.token ?? null}
          status={submittedDraft ? {
            error: !!submittedDraft.blocked,
            text: submittedDraft.blocked ? catalogError(submittedDraft) : 'Черновик сохранён на этом устройстве. Ожидает подтверждения сервера.',
          } : undefined}
          onClose={() => setForm(null)}
          onDelete={form.published && isAdmin ? async () => {
            if (await save(form.published!, { isDeleted: true })) setForm(null)
          } : undefined}
          onSave={async (row, categoryTitle) => {
            if (!sync.configured) {
              await saveMenuItem(db, row, categoryTitle, form.published)
              setForm(null)
              return
            }
            const mutationId = await stageMenuItem(db, row, categoryTitle, form.published)
            setSubmitted({ itemId: row.id, mutationId })
          }} />
      )}
    </div>
  )
}

function catalogError(entry: OutboxRow) {
  if (entry.lastError === 'duplicate_name') return 'Такое блюдо уже есть в этой категории.'
  return entry.lastError || 'Откройте черновик и проверьте поля.'
}

type FormRow = Omit<MenuItemRow, 'isDeleted' | 'needsReview' | 'sortOrder'>

/** Форма блюда: название, категория, цена, как продаётся; остальное (кухня/бар, выход, варианты, фото) — в «Дополнительно». Ошибки — под полями. */
export function ItemForm({ item, cats, existing, token, status, onClose, onSave, onDelete }: {
  item: MenuItemRow | null; cats: { id: string; title: string }[]; existing: MenuItemRow[]; token: string | null; onClose: () => void
  onSave: (row: FormRow, categoryTitle: string) => Promise<void> | void; onDelete?: () => void
  status?: { error: boolean; text: string }
}) {
  const [id] = useState(() => item?.id ?? `custom-${uuidv4()}`)
  const [kind, setKind] = useState<ProductKind>(item ? kindOf(item) : 'portion')
  const [name, setName] = useState(item?.nameRu ?? '')
  const [cat, setCat] = useState(item?.categoryId ?? cats[0]?.id ?? '')
  const [newCat, setNewCat] = useState('')
  const [price, setPrice] = useState(item ? String(kindOf(item) === 'weighted' ? pricePerKgOf(item) : item.price) : '')
  const [grams, setGrams] = useState(item?.weight ? String(item.weight) : '')
  const [kitchen, setKitchen] = useState(item ? stationOf(item) === 'kitchen' : true)
  const [variants, setVariants] = useState((item ? optionsOf(item).variants ?? [] : []).join(', '))
  const [extras, setExtras] = useState((item ? optionsOf(item).extras ?? [] : []).join(', '))
  const [pricedVariants, setPricedVariants] = useState<PricedVariant[]>(item?.options?.pricedVariants ?? [])
  const [img, setImg] = useState(item?.imageUrl ?? '')
  const [photo, setPhoto] = useState<(CompressedPhoto & { preview: string }) | null>(null)
  const [photoErr, setPhotoErr] = useState<string | null>(null)
  const [saveErr, setSaveErr] = useState<string | null>(null)
  const [busy, setBusy] = useState<'compress' | 'upload' | 'saving' | null>(null)
  const submitting = useRef(false)
  const [available, setAvailable] = useState(item?.available ?? true)
  const [tried, setTried] = useState(false)
  const [confirmDel, setConfirmDel] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const camRef = useRef<HTMLInputElement>(null)
  const priceN = Number(price.replace(/\D/g, '') || 0)
  const v = parseList(variants), x = parseList(extras)
  const draftTitle = normalizeName(newCat)
  const titleKey = draftTitle.toLowerCase()
  const category = cats.find((option) => cat === '__new'
    ? normalizeName(option.title).toLowerCase() === titleKey
    : option.id === cat)
  const categoryId = category?.id ?? cat
  const errs: ProductErrors = validateProduct({ id: item?.id, name, categoryId, newCategory: newCat, price: priceN, kind, weight: grams ? Number(grams) : null,
    variants: v, extras: x, pricedVariants, imageUrl: photo ? null : img }, existing)
  const show = (k: keyof ProductErrors) => (tried && errs[k] ? <span className="field-error" role="alert">{errs[k]}</span> : null)
  const preview = photo?.preview ?? img.trim()
  useEffect(() => () => { if (photo) URL.revokeObjectURL(photo.preview) }, [photo])

  const pick = async (f: File | undefined) => {
    if (!f) return
    setPhotoErr(null); setBusy('compress')
    try {
      const c = await compressPhoto(f)
      setPhoto({ ...c, preview: URL.createObjectURL(c.main) })
    } catch (e) { setPhotoErr(e instanceof Error ? e.message : String(e)) } finally { setBusy(null); if (fileRef.current) fileRef.current.value = ''; if (camRef.current) camRef.current.value = '' }
  }

  const submit = async () => {
    setTried(true)
    if (busy || submitting.current || Object.keys(errs).length) return
    submitting.current = true
    setSaveErr(null)
    let imageUrl = img.trim() || null
    try {
      if (photo) {
        if (!token) { setPhotoErr('Нужен вход по PIN'); return }
        setBusy('upload')
        try { imageUrl = await uploadMenuPhoto(token, photo.main, photo.thumb, photo.ext) } catch (e) {
          setPhotoErr(`${e instanceof Error ? e.message : String(e)}. Можно сохранить без фото — уберите его.`)
          return
        }
        setImg(imageUrl)
        setPhoto(null)
      }
      setBusy('saving')
      const catId = categoryId === '__new' ? `cat-${await uuidv5(`cf:menu:category:${titleKey}`)}` : categoryId
      await onSave({
        id, nameRu: normalizeName(name), categoryId: catId, kind,
        price: priceN, unit: kind === 'weighted' ? 'kg' : 'portion', pricePerKg: kind === 'weighted' ? priceN : null,
        weight: grams ? Number(grams) : null, isKitchen: kitchen, imageUrl, available,
        options: kind !== 'side_mix' && (v.length || x.length || pricedVariants.length)
          ? { ...(v.length ? { variants: v } : {}), ...(x.length ? { extras: x } : {}),
            ...(pricedVariants.length ? { pricedVariants: pricedVariants.map((option) => ({ ...option, label: normalizeName(option.label) })) } : {}) }
          : null,
      }, category?.title ?? (cat === '__new' ? draftTitle : cat))
    } catch (err) {
      setSaveErr(err instanceof Error ? err.message : 'Не удалось сохранить блюдо.')
    } finally {
      setBusy(null)
      submitting.current = false
    }
  }

  return (
    <Modal title={item ? 'Изменить блюдо' : 'Новое блюдо'} onClose={onClose} width={640}>
      <form className="grid gap-4 item-form" noValidate onSubmit={(e) => { e.preventDefault(); void submit() }}>
        {status && <p className={status.error ? 'banner banner-danger' : 'banner banner-info'} role={status.error ? 'alert' : 'status'}>{status.text}</p>}
        <div className="grid gap-2">
        <span className="field-label">Фото — по желанию</span>
        <div className="photo-field">
          <div className="photo-box" aria-label="Фото блюда">
            <MenuPhoto src={preview} alt="Фото блюда"
              fallback={<span className="photo-ph"><UtensilsCrossed size={28} aria-hidden />Без фото</span>} />
            {busy === 'compress' && <span className="photo-busy"><Loader2 size={22} className="spin" aria-hidden />Сжимаем…</span>}
          </div>
          <div className="grid gap-2 content-start">
            <input ref={fileRef} type="file" accept="image/*" hidden aria-label="Выбрать фото" data-testid="photo-input" onChange={(e) => void pick(e.target.files?.[0])} />
            <input ref={camRef} type="file" accept="image/*" capture="environment" hidden aria-label="Снять фото" onChange={(e) => void pick(e.target.files?.[0])} />
            <div className="grid grid-cols-2 gap-2">
              <button type="button" className="btn btn-lg" onClick={() => camRef.current?.click()} disabled={!!busy}><Camera size={20} />Камера</button>
              <button type="button" className="btn btn-lg" onClick={() => fileRef.current?.click()} disabled={!!busy}><ImageIcon size={20} />Галерея</button>
            </div>
            {preview && <button type="button" className="btn btn-ghost" onClick={() => { setPhoto(null); setImg('') }}><ImageOff size={18} />Убрать фото</button>}
            <span className="text-sm muted">{photo ? `Готово к загрузке: ${photo.width}×${photo.height}, ${Math.round(photo.main.size / 1024)} КБ` : 'Фото уменьшится до 800 px (~100 КБ).'}</span>
            {photoErr && <span className="field-error" role="alert">{photoErr}</span>}
          </div>
        </div>
        </div>
        <label className="grid gap-1"><span className="field-label">Название *</span>
          <input className="input input-lg" value={name} maxLength={NAME_MAX + 10} aria-invalid={tried && !!errs.name} onChange={(e) => setName(e.target.value)} />{show('name')}</label>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <label className="grid gap-1"><span className="field-label">Категория *</span>
            <select className="input input-lg" value={cat} onChange={(e) => setCat(e.target.value)} aria-invalid={tried && !!errs.category}>
              {cats.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
              <option value="__new">+ Новая категория…</option>
            </select></label>
          <label className="grid gap-1"><span className="field-label">{kind === 'weighted' ? 'Цена за 1 кг, сум *' : 'Цена, сум *'}</span>
            <input className="input input-lg" inputMode="numeric" aria-invalid={tried && !!errs.price} value={price ? formatUZS(priceN) : ''} onChange={(e) => setPrice(e.target.value.replace(/\D/g, '').slice(0, 9))} />{show('price')}</label>
        </div>
        {cat === '__new' && <input className="input" placeholder="Название новой категории" aria-label="Название новой категории" maxLength={60} value={newCat} onChange={(e) => setNewCat(e.target.value)} />}
        {show('category')}
        <div className="grid gap-1">
          <span className="field-label">Как продаётся</span>
          <div className="seg" role="radiogroup" aria-label="Тип" style={{ flexWrap: 'wrap' }}>
            {(Object.keys(KIND_LABEL) as ProductKind[]).map((k) => (
              <button key={k} type="button" role="radio" aria-checked={kind === k} onClick={() => setKind(k)}>{KIND_LABEL[k]}</button>
            ))}
          </div>
          <span className="text-sm muted">{KIND_HINT[kind]}</span>
        </div>
        <details className="adv" open={!!item && (!!item.weight || stationOf(item) === 'bar' || !!item.options)}>
          <summary className="cursor-pointer font-semibold py-2">Дополнительно <span className="muted text-sm font-normal">— кухня/бар, выход, варианты</span></summary>
          <div className="grid gap-3 pt-2">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 items-end">
              <div className="grid gap-1">
                <span className="field-label">Куда уходит заказ</span>
                <div className="seg" role="radiogroup" aria-label="Куда">
                  <button type="button" role="radio" aria-checked={kitchen} onClick={() => setKitchen(true)}>Кухня</button>
                  <button type="button" role="radio" aria-checked={!kitchen} onClick={() => setKitchen(false)}>Бар</button>
                </div>
              </div>
              {kind !== 'weighted' && (
                <label className="grid gap-1"><span className="field-label">Выход, г</span>
                  <input className="input" inputMode="numeric" value={grams} onChange={(e) => setGrams(e.target.value.replace(/\D/g, '').slice(0, 6))} />{show('weight')}</label>
              )}
            </div>
            {kind !== 'side_mix' && kind !== 'with_side' && (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <label className="grid gap-1"><span className="field-label">Варианты, через запятую</span>
                  <input className="input" placeholder="Микс, Крылья, Стрипсы" value={variants} onChange={(e) => setVariants(e.target.value)} /></label>
                <label className="grid gap-1"><span className="field-label">Добавки без доплаты</span>
                  <input className="input" placeholder="Острый" value={extras} onChange={(e) => setExtras(e.target.value)} /></label>
              </div>
            )}
            {(kind === 'portion' || pricedVariants.length > 0) && (
              <fieldset className="grid gap-2">
                <legend className="field-label">Размеры и варианты с доплатой</legend>
                {pricedVariants.map((option, index) => (
                  <div className="flex flex-wrap items-end gap-2" key={option.id}>
                    <label className="grid gap-1 flex-1"><span className="field-label">Название</span>
                      <input className="input" aria-label={`Название варианта ${index + 1}`} value={option.label} maxLength={40}
                        onChange={(e) => setPricedVariants((rows) => rows.map((row) => row.id === option.id ? { ...row, label: e.target.value } : row))} />
                    </label>
                    <label className="grid gap-1"><span className="field-label">Доплата, сум</span>
                      <input className="input w-32" aria-label={`Доплата варианта ${index + 1}`} type="number" min="0" step="1" value={option.surcharge}
                        onChange={(e) => setPricedVariants((rows) => rows.map((row) => row.id === option.id ? { ...row, surcharge: Number(e.target.value) } : row))} />
                    </label>
                    <button className="btn btn-icon" type="button" aria-label={`Удалить вариант ${index + 1}`}
                      onClick={() => setPricedVariants((rows) => rows.filter((row) => row.id !== option.id))}><X size={18} aria-hidden /></button>
                  </div>
                ))}
                {kind === 'portion' && pricedVariants.length < 8 && (
                  <button className="btn self-start" type="button" onClick={() => setPricedVariants((rows) => [...rows, { id: uuidv4(), label: '', surcharge: 0 }])}>
                    <Plus size={16} aria-hidden />Добавить размер или вариант
                  </button>
                )}
              </fieldset>
            )}
            {show('options')}
          </div>
        </details>
        <label className="flex items-center justify-between gap-3" style={{ minHeight: 48 }}>
          <span className="font-semibold">В продаже</span>
          <span className="switch"><input type="checkbox" role="switch" checked={available} onChange={(e) => setAvailable(e.target.checked)} aria-label="В продаже" /><span aria-hidden /></span>
        </label>
        {tried && Object.keys(errs).length > 0 && <p className="field-error" role="alert">Проверьте поля, отмеченные выше</p>}
        {saveErr && <p className="field-error" role="alert">{saveErr}</p>}
        {confirmDel && <div className="danger-note" role="alert"><Trash2 size={22} aria-hidden /><div><b>Убрать «{item?.nameRu}» из меню?</b><span className="block">Блюдо исчезнет из кассы. Прошлые продажи в отчётах останутся.</span></div></div>}
        {onDelete && (confirmDel
          ? <button type="button" className="btn btn-lg btn-danger-solid" onClick={onDelete}><Trash2 size={18} />Да, убрать</button>
          : <button type="button" className="btn btn-lg btn-danger" onClick={() => setConfirmDel(true)}><X size={18} />Убрать из меню</button>)}
        <div className="form-actions grid gap-2" style={{ gridTemplateColumns: '1fr 2fr' }}>
          <button type="button" className="btn btn-lg" onClick={onClose}>Отмена</button>
          <button className="btn btn-lg btn-primary" type="submit" disabled={!!busy}>{busy === 'upload' ? <><Loader2 size={18} className="spin" />Загружаем фото…</> : 'Сохранить'}</button>
        </div>
      </form>
    </Modal>
  )
}
