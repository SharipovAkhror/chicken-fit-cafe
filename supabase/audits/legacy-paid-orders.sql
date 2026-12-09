-- Chicken Fit legacy paid-order manifest. Run with supabase db query --read-only.
-- Choose the newest primary-cache copy of each identity, then the newest outbox copy as fallback.
-- All exported values are aggregates. Receipt data and identifiers remain in the database.
with snapshots as (
  select id, captured_at,
         (raw #>> '{keys,chickenfit_pos_orders_v1}')::jsonb as main_orders,
         (raw #>> '{keys,chickenfit_outbox_orders_v1}')::jsonb as outbox_orders,
         (raw #>> '{keys,chickenfit_pos_shifts_v1}')::jsonb as shift_history,
         (raw #>> '{keys,chickenfit_pos_current_shift_v1}')::jsonb as current_shift
  from public.legacy_snapshots
), receipts as (
  select s.id as snapshot_id, s.captured_at, j->>'id' as legacy_id, j as receipt, false as from_outbox, ord
  from snapshots s,
       lateral jsonb_array_elements(case when jsonb_typeof(main_orders) = 'array' then main_orders else '[]'::jsonb end) with ordinality as e(j, ord)
  where jsonb_typeof(j) = 'object' and coalesce(j->'id', 'null'::jsonb) not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, to_jsonb(''::text))
  union all
  select s.id, s.captured_at, coalesce(j->'payload'->>'id', j->>'id'), j->'payload', true, ord
  from snapshots s,
       lateral jsonb_array_elements(case when jsonb_typeof(outbox_orders) = 'array' then outbox_orders else '[]'::jsonb end) with ordinality as e(j, ord)
  where jsonb_typeof(j->'payload') = 'object'
    and coalesce(nullif(j->'payload'->'id', 'null'::jsonb), j->'id', 'null'::jsonb) not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, to_jsonb(''::text))
), stable as (
  select distinct on (legacy_id) *,
         case when legacy_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
              then legacy_id::uuid
              else extensions.uuid_generate_v5('a3d4c1e2-5b6f-4c7d-8e9f-0a1b2c3d4e5f', 'cf:order:' || legacy_id) end as order_uuid
  from receipts
  order by legacy_id, from_outbox, captured_at desc, snapshot_id, case when from_outbox then ord else -ord end
), candidates as (
  select s.*,
         case when pg_input_is_valid(receipt->>'createdAt', 'timestamp with time zone') then (receipt->>'createdAt')::timestamptz end as created_at,
         case when pg_input_is_valid(receipt->>'paidAt', 'timestamp with time zone') then (receipt->>'paidAt')::timestamptz end as paid_at_direct,
         case when receipt->>'paidAt' ~ '^[0-9]{2}[.][0-9]{2}[.][0-9]{4} [0-9]{2}:[0-9]{2}:[0-9]{2}$' then to_timestamp((receipt->>'paidAt') || ' +05:00', 'DD.MM.YYYY HH24:MI:SS TZH:TZM') end as paid_at_samarkand,
         case when pg_input_is_valid(receipt->>'total', 'numeric') then round((receipt->>'total')::numeric) end as total_uzs,
         case when receipt->>'status' in ('completed', 'cooking', 'ready') then receipt->>'status' else 'other' end as source_status,
         nullif(receipt->>'shiftId', '') as source_shift_id,
         exists (select from public.applied_mutations a
                 where a.mutation_id = extensions.uuid_generate_v5('a3d4c1e2-5b6f-4c7d-8e9f-0a1b2c3d4e5f', 'cf:rescue:order:' || s.legacy_id)) as mutation_already_applied
  from stable s
  where receipt->'isPaid' = 'true'::jsonb and jsonb_typeof(receipt->'paidAt') = 'string'
    and nullif(receipt->>'paidAt', '') is not null
    and not exists (select from public.orders o where o.id = s.order_uuid or o.legacy_id = s.legacy_id)
), dates as (
  select c.*,
         coalesce(prod.business_date, (created_at at time zone 'Asia/Samarkand')::date) as existing_shift_or_created_day,
         coalesce((source_shift.opened_at at time zone 'Asia/Samarkand')::date, (created_at at time zone 'Asia/Samarkand')::date) as source_business_day,
         prod.id is not null as existing_shift,
         source_shift.opened_at is not null as has_source_shift
  from candidates c
  join snapshots s on s.id = c.snapshot_id
  left join lateral (
    select (j->>'openedAt')::timestamptz as opened_at
    from jsonb_array_elements(
      (case when jsonb_typeof(s.shift_history) = 'array' then s.shift_history else '[]'::jsonb end) ||
      (case when jsonb_typeof(s.current_shift) = 'object' then jsonb_build_array(s.current_shift) else '[]'::jsonb end)
    ) with ordinality as e(j, ord)
    where j->>'id' = c.source_shift_id and pg_input_is_valid(j->>'openedAt', 'timestamp with time zone')
    order by ord desc limit 1
  ) source_shift on true
  left join public.shifts prod on prod.id = case
    when c.source_shift_id ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
      then c.source_shift_id::uuid
    else extensions.uuid_generate_v5('a3d4c1e2-5b6f-4c7d-8e9f-0a1b2c3d4e5f', 'cf:shift:' || c.source_shift_id) end
)
select case when grouping(source_business_day) = 1 then 'total' else coalesce(source_business_day::text, 'unknown') end as source_business_day,
       count(*) as orders, sum(total_uzs) as total_uzs,
       count(*) filter (where source_status = 'completed') as completed,
       count(*) filter (where source_status = 'cooking') as cooking,
       count(*) filter (where source_status = 'ready') as ready,
       count(*) filter (where source_status = 'other') as other_status,
       count(*) filter (where created_at is null or coalesce(paid_at_samarkand, paid_at_direct) is null or total_uzs is null) as invalid_required_fields_after_normalization,
       count(*) filter (where paid_at_direct is null) as rejected_original_paid_timestamps,
       count(*) filter (where coalesce(paid_at_samarkand, paid_at_direct) + interval '1 second' < created_at) as normalized_payment_before_order,
       count(*) filter (where source_shift_id is not null) as with_shift_reference,
       count(*) filter (where has_source_shift) as with_source_shift,
       count(*) filter (where existing_shift) as with_existing_shift,
       count(*) filter (where existing_shift_or_created_day is distinct from source_business_day) as business_day_diff_without_source_shift,
       count(*) filter (where mutation_already_applied) as previously_applied_mutations
from dates
group by grouping sets ((source_business_day), ())
order by grouping(source_business_day), source_business_day;
