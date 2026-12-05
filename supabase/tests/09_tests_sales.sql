\set ON_ERROR_STOP 1
begin;

insert into public.menu_items(id, name_ru, price) values
  ('report-chicken', 'Курица', 31), ('report-tea', 'Чай', 31), ('report-tea-2', 'Чай', 40);

insert into public.orders (id, order_number, order_type, items, total_amount, discount_amount, delivery_fee,
                           payment_method, payment_status, status, source, created_at, paid_at, business_date)
values
  ('09000000-0000-4000-8000-000000000001', '09-a', 'delivery', '[]', 102, 1, 10, 'cash', 'paid', 'completed', 'pos',
   '2026-01-07 18:00:00+00', '2026-01-07 19:00:00+00', '2026-01-07'),
  ('09000000-0000-4000-8000-000000000002', '09-b', 'takeaway',
   '[{"id":"report-tea-2","name":"Чай","price":40,"qty":1},{"name":"Хлеб","price":35}]',
   75, 0, 0, 'click_payme', 'paid', 'completed', 'pos', '2026-01-08 12:00:00+00', '2026-01-08 12:00:00+00', '2026-01-08'),
  ('09000000-0000-4000-8000-000000000003', '09-c', 'takeaway', '[]', 23, 0, 0, null, 'paid', 'completed', 'legacy_rescue',
   '2026-01-08 12:00:00+00', '2026-01-08 12:00:00+00', '2026-01-08'),
  ('09000000-0000-4000-8000-000000000004', '09-d', 'takeaway', '[]', 900, 0, 0, null, 'unpaid', 'cancelled', 'pos',
   '2026-01-08 12:00:00+00', null, '2026-01-08'),
  ('09000000-0000-4000-8000-000000000005', '09-e', 'takeaway', '[]', 800, 0, 0, null, 'unpaid', 'open', 'pos',
   '2026-01-08 12:00:00+00', null, '2026-01-08'),
  ('09000000-0000-4000-8000-000000000006', '09-f', 'takeaway', '[]', 700, 0, 0, 'cash', 'paid', 'completed', 'dev_test',
   '2026-01-08 12:00:00+00', '2026-01-08 12:00:00+00', '2026-01-08'),
  ('09000000-0000-4000-8000-000000000007', '09-g', 'takeaway', '[]', 7, 0, 0, 'cash', 'paid', 'completed', 'pos',
   '2026-01-07 18:00:00+00', '2026-01-07 18:59:59+00', '2026-01-07'),
  ('09000000-0000-4000-8000-000000000008', '09-h', 'takeaway', '[{"name":"Блюдо","price":5},{"name":"Пусто"}]',
   11, 0, 0, 'cash', 'paid', 'completed', 'pos', '2026-01-08 12:00:00+00', '2026-01-08 12:00:00+00', '2026-01-08');

insert into public.order_items(order_id, position, menu_item_id, name_snapshot, unit_price, qty, weight_kg, line_total) values
  ('09000000-0000-4000-8000-000000000001', 0, 'report-chicken', 'Курица 450 г', 31, 1, 0.45, 31),
  ('09000000-0000-4000-8000-000000000001', 1, 'report-chicken', 'Курица 550 г', 31, 1, 0.55, 31),
  ('09000000-0000-4000-8000-000000000001', 2, 'report-tea', 'Старое название', 16, 2, null, 31);

update public.orders set data_quality = array['payment_date_inferred'] where id = '09000000-0000-4000-8000-000000000003';

-- Прямые тестовые сессии оставляют неизменными счётчики входа и пин-коды соседних проверок.
insert into public.staff_sessions (token_hash, staff_id, device_id, expires_at)
select encode(extensions.digest('sales-' || role, 'sha256'), 'hex'), min(id::text)::uuid, 'report-test', now() + interval '1 hour'
  from public.staff where is_active and not is_test and role in ('admin', 'cashier', 'kitchen') group by role;
with staff as (
  insert into public.staff(name, role, pin_hash, is_test) values ('Проверка отчётов', 'cashier', 'fixture', true) returning id
)
insert into public.staff_sessions (token_hash, staff_id, device_id, expires_at)
select encode(extensions.digest('sales-test-cashier', 'sha256'), 'hex'), id, 'report-test', now() + interval '1 hour' from staff;

set local role anon;
do $$
declare r jsonb; v_total jsonb; i jsonb; v_sum numeric;
begin
  begin perform public.report_sales('missing-sales-token', '2026-01-08', '2026-01-08');
    raise exception 'FAIL: report accepted invalid session';
  exception when others then if sqlerrm <> 'unauthorized' then raise; end if; end;
  begin perform public.report_sales('sales-kitchen', '2026-01-08', '2026-01-08');
    raise exception 'FAIL: kitchen reads sales report';
  exception when insufficient_privilege then null; end;
  begin perform public.report_sales('sales-test-cashier', '2026-01-08', '2026-01-08');
    raise exception 'FAIL: test cashier reads sales report';
  exception when insufficient_privilege then null; end;
  begin perform public.report_sales('sales-admin', '2026-01-09', '2026-01-08');
    raise exception 'FAIL: reverse report range';
  exception when invalid_parameter_value then null; end;
  begin perform public.report_sales('sales-admin', '2026-01-01', '2027-01-02');
    raise exception 'FAIL: report range over 366 days';
  exception when invalid_parameter_value then null; end;
  perform public.report_sales('sales-admin', '2026-01-01', '2027-01-01');
  begin perform public.report_sales('sales-admin', null, '2026-01-08');
    raise exception 'FAIL: absent report date';
  exception when invalid_parameter_value then null; end;
  begin perform public.report_sales('sales-admin', '-infinity', '2026-01-08');
    raise exception 'FAIL: unbounded report date';
  exception when invalid_parameter_value then null; end;

  r := public.report_sales('sales-cashier', '2026-01-07', '2026-01-07');
  if (r->'totals'->>'revenue')::int is distinct from 7 then raise exception 'FAIL: sale moved before paid day %', r; end if;

  r := public.report_sales('sales-admin', '2026-01-08', '2026-01-08');
  v_total := r->'totals';
  if v_total is distinct from '{"orders":4,"revenue":211,"cash":113,"click":75,"other_payment":23,"discounts":1,"delivery":10,"unallocated":34,"cancelled":1,"unpaid_open":1}'::jsonb
    then raise exception 'FAIL: paid report totals %', v_total; end if;
  if r->'by_day'->0->>'day' is distinct from '2026-01-08' or (r->'by_day'->0->>'revenue')::int is distinct from 211
    then raise exception 'FAIL: daily grouping %', r->'by_day'; end if;
  if (r->'quality'->>'unallocated_orders')::int is distinct from 2 or (r->'quality'->>'snapshot_item_orders')::int is distinct from 1
     or (r->'quality'->>'paid_date_inferred')::int is distinct from 1
    then raise exception 'FAIL: item coverage flags %', r->'quality'; end if;

  select sum((item->>'net')::numeric) into v_sum from jsonb_array_elements(r->'by_item') item;
  if v_sum is distinct from 167 then raise exception 'FAIL: allocation %', r->'by_item'; end if;
  select item into i from jsonb_array_elements(r->'by_item') item where item->>'id' = 'menu:report-chicken';
  if i is distinct from '{"id":"menu:report-chicken","name":"Курица","qty":2,"portion_qty":0,"weight_kg":1,"gross":62,"net":61}'::jsonb
    then raise exception 'FAIL: weighted report %', i; end if;
  if (select count(*) from jsonb_array_elements(r->'by_item') item where item->>'name' = 'Чай') is distinct from 2::bigint
    then raise exception 'FAIL: same-name products combined %', r->'by_item'; end if;
  raise notice 'OK sales: access, range, payment date, legacy snapshots, quantities, monetary allocation';
end $$;
rollback;
