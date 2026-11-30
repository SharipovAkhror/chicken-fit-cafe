-- Supabase SQL Editor or psql with an existing owner connection. One aggregate result.
begin transaction read only;
set local statement_timeout = '10s';

with
window_start as (
  select ((timezone('Asia/Samarkand', now())::date - 29)::timestamp at time zone 'Asia/Samarkand') as since
),
catalog as (
  select m.id, m.name_ru, case
    when m.is_deleted then 'archived'
    when m.needs_review then 'review'
    when c.id is null or c.is_active is false then 'uncategorized_or_inactive'
    when not m.available then 'stop_list'
    else 'available'
  end as state
  from public.menu_items m
  left join public.categories c on c.id = m.category_id
),
old_reconciliation as (
  select menu_item_id as id, max(changed_at) as last_hidden_at
  from public.menu_item_history
  where new_values = jsonb_build_object('id', menu_item_id, 'needsReview', true, 'available', false)
  group by menu_item_id
),
menu_history as (
  select h.menu_item_id, h.source, h.old_values, h.new_values
  from public.menu_item_history h, window_start w
  where h.changed_at >= w.since
),
paid_orders as (
  select o.id, o.total_amount, o.source, o.paid_at
  from public.orders o, window_start w
  where o.source <> 'dev_test' and o.status <> 'cancelled' and o.payment_status = 'paid'
    and coalesce(o.paid_at, o.created_at) >= w.since
),
paid_lines as (
  select i.*
  from paid_orders o join public.order_items i on i.order_id = o.id
),
events as (
  select e.order_id, e.type, e.payload
  from public.order_events e
  join public.orders o on o.id = e.order_id
  cross join window_start w
  where o.source <> 'dev_test' and e.at >= w.since
),
weights as (
  select i.menu_item_id, i.weight_kg, count(*) as line_count, sum(i.qty) as portions
  from paid_lines i where i.menu_item_id is not null and i.weight_kg > 0
  group by i.menu_item_id, i.weight_kg
),
ranked_weights as (
  select *, row_number() over (partition by menu_item_id order by line_count desc, weight_kg) as rank
  from weights
),
weight_rows as (
  select fw.menu_item_id as id, max(m.name_ru) as current_name, max(m.weight) as current_catalog_grams,
         jsonb_agg(jsonb_build_object('grams', fw.weight_kg * 1000, 'lines', fw.line_count, 'portions', fw.portions)
           order by fw.rank) as most_common
  from ranked_weights fw left join public.menu_items m on m.id = fw.menu_item_id
  where fw.rank <= 6
  group by fw.menu_item_id
),
pairings as (
  select i.menu_item_id as id, count(*) filter (
    where i.garnish_mix is not null and jsonb_typeof(i.garnish_mix) = 'array' and i.garnish_mix <> '[]'::jsonb
  ) as mixture_lines, count(*) as line_count
  from paid_lines i
  where i.menu_item_id is not null
  group by i.menu_item_id
  having count(*) filter (where i.garnish_mix is not null and jsonb_typeof(i.garnish_mix) = 'array' and i.garnish_mix <> '[]'::jsonb) > 0
)
select jsonb_build_object(
  'since', (select since from window_start),
  'as_of', now(),
  'catalog', jsonb_build_object(
    'total', (select count(*) from catalog),
    'public', (select count(*) from catalog where state in ('available', 'stop_list')),
    'by_state', (select coalesce(jsonb_object_agg(state, row_count), '{}'::jsonb)
      from (select state, count(*) as row_count from catalog group by state) s),
    'outside_public_menu', (select coalesce(jsonb_agg(to_jsonb(c) order by c.id), '[]'::jsonb)
      from catalog c where c.state not in ('available', 'stop_list'))
  ),
  'legacy_recovery', jsonb_build_object(
    'snapshots', (select count(*) from public.legacy_snapshots),
    'last_snapshot', (select max(received_at) from public.legacy_snapshots),
    'october_backup_schema_present', exists (select 1 from pg_catalog.pg_namespace where nspname = 'backup_20261007'),
    'products_hidden_by_old_reconciliation', (select count(*) from old_reconciliation),
    'old_reconciliation_items', (select coalesce(jsonb_agg(jsonb_build_object(
      'id', h.id, 'name_ru', c.name_ru, 'current_state', coalesce(c.state, 'absent'), 'last_hidden_at', h.last_hidden_at
    ) order by h.id), '[]'::jsonb) from old_reconciliation h left join catalog c using(id))
  ),
  'menu_edits', (
    select coalesce(jsonb_object_agg(source, jsonb_build_object(
      'events', events, 'products', products, 'new_products', additions,
      'catalog_price_changes', price_changes, 'catalog_weight_changes', weight_changes,
      'archived', archived, 'restored', restored, 'stopped', stopped, 'returned_to_sale', resumed
    )), '{}'::jsonb)
    from (
      select source, count(*) as events, count(distinct menu_item_id) as products,
        count(*) filter (where old_values is null) as additions,
        count(*) filter (where old_values is not null and new_values ? 'price' and new_values->'price' <> 'null'::jsonb
          and old_values->'price' is distinct from new_values->'price') as price_changes,
        count(*) filter (where old_values is not null and new_values ? 'weight' and new_values->'weight' <> 'null'::jsonb
          and old_values->'weight' is distinct from new_values->'weight') as weight_changes,
        count(*) filter (where old_values->'is_deleted' = 'false'::jsonb and new_values->'isDeleted' = 'true'::jsonb) as archived,
        count(*) filter (where old_values->'is_deleted' = 'true'::jsonb and new_values->'isDeleted' = 'false'::jsonb) as restored,
        count(*) filter (where old_values->'available' = 'true'::jsonb and new_values->'available' = 'false'::jsonb) as stopped,
        count(*) filter (where old_values->'available' = 'false'::jsonb and new_values->'available' = 'true'::jsonb) as resumed
      from menu_history group by source
    ) h
  ),
  'orders', jsonb_build_object(
    'paid', (select count(*) from paid_orders),
    'legacy_paid', (select count(*) from paid_orders where source = 'legacy_rescue'),
    'without_payment_date', (select count(*) from paid_orders where paid_at is null),
    'paid_without_line_details', (select count(*) from paid_orders o where o.total_amount > 0
      and not exists (select 1 from paid_lines i where i.order_id = o.id)),
    'price_override_events', (select count(*) from events where type = 'price_override'),
    'orders_with_price_override_events', (select count(distinct order_id) from events where type = 'price_override'),
    'paid_lines_with_price_override', (select count(*) from paid_lines where original_price is not null and unit_price <> original_price),
    'weighted_paid_lines', (select count(*) from paid_lines where weight_kg > 0)
  ),
  'kitchen', jsonb_build_object(
    'orders_with_sent_state', (select count(distinct order_id) from events where payload->>'status' = 'sent'),
    'orders_started', (select count(distinct order_id) from events where type = 'status' and payload->>'status' = 'cooking'),
    'orders_ready', (select count(distinct order_id) from events where type = 'status' and payload->>'status' = 'ready'),
    'orders_served_or_completed', (select count(distinct order_id) from events where type = 'status' and payload->>'status' in ('served','completed'))
  ),
  'recorded_weights_by_product', (select coalesce(jsonb_agg(to_jsonb(w) order by id), '[]'::jsonb) from weight_rows w),
  'products_with_garnish_mixes', (select coalesce(jsonb_agg(to_jsonb(p) order by mixture_lines desc, id), '[]'::jsonb) from pairings p)
) as operational_audit;

commit;
