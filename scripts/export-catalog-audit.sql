-- Supabase SQL Editor: save the single JSON value to a private file.
begin transaction read only;
set local statement_timeout = '10s';

select jsonb_build_object(
  'schema', 'chickenfit-catalog-export/1',
  'capturedAt', now(),
  'categories', (
    select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]'::jsonb)
    from (select id, title_ru, sort_order, is_active from public.categories) c
  ),
  'items', (
    select coalesce(jsonb_agg(to_jsonb(m) order by m.id), '[]'::jsonb)
    from (
      select id, category_id, name_ru, price, price_per_kg, unit, weight, available,
             is_deleted, needs_review, updated_at
      from public.menu_items
    ) m
  ),
  'oldReconciliation', (
    select coalesce(jsonb_agg(to_jsonb(h) order by h.id), '[]'::jsonb)
    from (
      select menu_item_id as id, max(changed_at) as last_hidden_at, count(*) as event_count
      from public.menu_item_history
      where new_values = jsonb_build_object('id', menu_item_id, 'needsReview', true, 'available', false)
      group by menu_item_id
    ) h
  )
) as catalog_export;

rollback;
