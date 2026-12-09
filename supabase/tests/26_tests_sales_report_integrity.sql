\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('sales-integrity-fixture'), id, 'sales-integrity-test', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

insert into public.orders(id, order_number, order_type, items, total_amount, subtotal, discount_amount, delivery_fee,
  payment_method, payment_status, status, source, created_at, paid_at, business_date, reopened_at)
values
  ('26000000-0000-4000-8000-000000000001', '26-a', 'takeaway', '[]', 120000, 120000, 0, 0,
    'cash', 'paid', 'completed', 'pos', '2026-02-06 23:55+05', '2026-02-07 00:01+05', '2026-02-06', null),
  ('26000000-0000-4000-8000-000000000002', '26-b', 'delivery', '[]', 110000, 120000, 20000, 10000,
    'click_payme', 'paid', 'completed', 'pos', '2026-02-07 00:00+05', '2026-02-07 00:03+05', '2026-02-07', '2026-02-07 00:02+05'),
  ('26000000-0000-4000-8000-000000000003', '26-c', 'delivery', '[]', 60000, null, 0, 70000,
    'cash', 'paid', 'completed', 'pos', '2026-02-07 01:00+05', '2026-02-07 01:01+05', '2026-02-07', null),
  ('26000000-0000-4000-8000-000000000004', '26-d', 'dine_in', '[]', 50000, 50000, 0, 0,
    'cash', 'paid', 'completed', 'pos', '2026-02-07 01:00+05', '2026-02-07 01:01+05', '2026-02-07', null),
  ('26000000-0000-4000-8000-000000000005', '26-e', 'takeaway', '[{"name":"Snapshot dish","price":35000,"qty":1}]', 35000, null, 0, 0,
    null, 'paid', 'completed', 'legacy_rescue', '2026-02-07 01:00+05', '2026-02-07 01:01+05', '2026-02-07', null),
  ('26000000-0000-4000-8000-000000000006', '26-f', 'takeaway',
    '[{"name":"Incomplete rows","price":20000,"qty":1},{"name":"Missing free line","price":0,"qty":1}]', 20000, 20000, 0, 0,
    'click_payme', 'paid', 'completed', 'pos', '2026-02-07 01:00+05', '2026-02-07 01:01+05', '2026-02-07', null),
  ('26000000-0000-4000-8000-000000000007', '26-g', 'dine_in', '[]', 0, 10000, 10000, 0,
    'cash', 'paid', 'completed', 'pos', '2026-02-07 01:00+05', '2026-02-07 01:01+05', '2026-02-07', null);

insert into public.order_items(order_id, position, name_snapshot, unit_price, qty, line_total) values
  ('26000000-0000-4000-8000-000000000001', 1, 'Unverified amount', 10000, 1, 10000),
  ('26000000-0000-4000-8000-000000000002', 1, 'Delivery dish A', 80000, 1, 80000),
  ('26000000-0000-4000-8000-000000000002', 2, 'Delivery dish B', 40000, 1, 40000),
  ('26000000-0000-4000-8000-000000000006', 1, 'Incomplete rows', 20000, 1, 20000),
  ('26000000-0000-4000-8000-000000000007', 1, 'Fully discounted dish', 10000, 1, 10000);

set local role anon;
do $$
declare
  r jsonb := public.report_sales('sales-integrity-fixture', '2026-02-07', '2026-02-07');
  t jsonb := r->'totals';
  q jsonb := r->'quality';
  dish_net bigint;
begin
  if (r->>'as_of')::timestamptz is distinct from statement_timestamp() then
    raise exception 'FAIL: report has no server statement timestamp';
  end if;
  if t is distinct from '{"orders":7,"revenue":395000,"cash":230000,"click":130000,"other_payment":35000,
      "discounts":30000,"delivery":10000,"unallocated":250000,"cancelled":0,"unpaid_open":0}'::jsonb then
    raise exception 'FAIL: sales totals did not preserve recorded receipts or isolate unverified amounts: %', t;
  end if;
  if r->'by_channel' is distinct from '[{"order_type":"delivery","orders":2,"revenue":170000},
      {"order_type":"dine_in","orders":2,"revenue":50000},{"order_type":"takeaway","orders":3,"revenue":175000}]'::jsonb then
    raise exception 'FAIL: channel totals: %', r->'by_channel';
  end if;
  if (q->>'reopened_orders')::int is distinct from 1
     or (q->>'inconsistent_item_orders')::int is distinct from 3
     or (q->>'snapshot_item_orders')::int is distinct from 1
     or (q->>'unallocated_orders')::int is distinct from 4 then
    raise exception 'FAIL: data coverage: %', q;
  end if;
  select sum((item->>'net')::bigint) into dish_net from jsonb_array_elements(r->'by_item') item;
  if dish_net is distinct from 135000::bigint
     or dish_net + (t->>'delivery')::bigint + (t->>'unallocated')::bigint <> (t->>'revenue')::bigint
     or jsonb_array_length(r->'by_item') <> 4
     or not (r->'by_item' @> '[{"name":"Fully discounted dish","gross":10000,"net":0},
       {"name":"Delivery dish A","net":66667},{"name":"Delivery dish B","net":33333},{"name":"Snapshot dish","net":35000}]') then
    raise exception 'FAIL: verified dishes only, exact rounding and zero-price coverage: %', r->'by_item';
  end if;
  raise notice 'OK sales integrity: paid totals preserved, unsafe dish allocation withheld, channels, server timestamp';
end $$;
rollback;
