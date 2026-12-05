\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions (token_hash, staff_id, device_id, expires_at)
select public._hash_token('scope-' || role), min(id::text)::uuid, 'scope-test', now() + interval '1 hour'
  from public.staff where is_active and not is_test and role in ('cashier', 'kitchen') group by role;
with staff as (
  insert into public.staff(name, role, pin_hash, is_test) values ('Проверка изоляции', 'cashier', 'fixture', true) returning id
)
insert into public.staff_sessions (token_hash, staff_id, device_id, expires_at)
select public._hash_token('scope-test'), id, 'scope-test', now() + interval '1 hour' from staff;

insert into public.orders(id, order_number, order_type, items, total_amount, status, payment_status, payment_method,
                          paid_at, business_date, source, customer_phone, delivery_address)
values
  ('15000000-0000-4000-8000-000000000001', '15-a', 'delivery',
   '[{"id":"dish","name":"Обед","qty":1,"price":10000,"isKitchen":true,"notes":"Без лука"},{"id":"drink","name":"Чай","qty":1,"price":4000,"isKitchen":false}]',
   14000, 'sent', 'paid', 'cash', now(), public._business_date(now()), 'pos', '5550100', 'fixture'),
  ('15000000-0000-4000-8000-000000000002', '15-b', 'takeaway', '[]',
   10, 'sent', 'unpaid', null, null, public._business_date(now()), 'dev_test', null, null);

set local role anon;
do $$
declare
  prod_id uuid := '15000000-0000-4000-8000-000000000001';
  test_id uuid := '15000000-0000-4000-8000-000000000002';
  kitchen text := 'scope-kitchen';
  k jsonb; b jsonb; o jsonb;
begin
  k := public.pos_pull(kitchen, null);
  select item into o from jsonb_array_elements(k->'orders') item where item->>'id' = prod_id::text;
  if o is null or o ?| array['customer_phone', 'delivery_address', 'total_amount', 'payment_method', 'notes', 'cashier_name']
     or o->>'payment_status' <> 'paid' or o->>'kitchen_sent_at' is null
     or o->'items' is distinct from '[{"id":"dish","name":"Обед","qty":1,"isKitchen":true,"notes":"Без лука"}]'::jsonb
     or k->'shifts' <> '[]'::jsonb or k->'menu' <> '[]'::jsonb then raise exception 'FAIL: kitchen projection %', o; end if;

  b := public.pos_pull('scope-test', null);
  if exists (select 1 from jsonb_array_elements(b->'orders') item where item->>'source' is distinct from 'dev_test')
     or not exists (select 1 from jsonb_array_elements(b->'orders') item where item->>'id' = test_id::text)
     or exists (select 1 from jsonb_array_elements(b->'shifts') item where item->>'source' is distinct from 'dev_test')
    then raise exception 'FAIL: test pull scope'; end if;
  b := public.pos_pull('scope-cashier', null);
  if not exists (select 1 from jsonb_array_elements(b->'orders') item where item->>'id' = prod_id::text and item->>'total_amount' = '14000')
     or exists (select 1 from jsonb_array_elements(b->'orders') item where item->>'id' = test_id::text)
    then raise exception 'FAIL: cashier pull scope'; end if;

  begin perform public.pos_apply_mutation(kitchen, gen_random_uuid(), 'order.upsert', jsonb_build_object('id', prod_id));
    raise exception 'FAIL: kitchen can write financial fields';
  exception when insufficient_privilege then null; end;
  begin perform public.pos_apply_mutation('scope-test', gen_random_uuid(), 'order.upsert', jsonb_build_object('id', prod_id));
    raise exception 'FAIL: test cashier can write live order';
  exception when insufficient_privilege then null; end;
  b := public.pos_apply_mutation(kitchen, gen_random_uuid(), 'order.set_status', jsonb_build_object('id', prod_id, 'status', 'ready'));
  if b->'result'->>'ignored' is distinct from 'order_status_not_changed' then raise exception 'FAIL: kitchen skipped a status'; end if;
  b := public.pos_apply_mutation(kitchen, gen_random_uuid(), 'order.set_status', jsonb_build_object('id', test_id, 'status', 'cooking'));
  if b->'result'->>'ignored' is distinct from 'order_status_not_changed' then raise exception 'FAIL: kitchen changed test ticket'; end if;

  perform public.pos_apply_mutation(kitchen, gen_random_uuid(), 'order.set_status', jsonb_build_object('id', prod_id, 'status', 'cooking'));
  perform public.pos_apply_mutation(kitchen, gen_random_uuid(), 'order.set_status', jsonb_build_object('id', prod_id, 'status', 'ready'));
  perform public.pos_apply_mutation(kitchen, gen_random_uuid(), 'order.set_status', jsonb_build_object('id', prod_id, 'status', 'served'));
  k := public.pos_pull(kitchen, now() - interval '1 second');
  select item into o from jsonb_array_elements(k->'orders') item where item->>'id' = prod_id::text;
  if o->>'status' is distinct from 'completed' or o->'items' is distinct from '[]'::jsonb
    then raise exception 'FAIL: completion delta %', o; end if;
  if exists (select 1 from jsonb_array_elements(public.pos_pull(kitchen, null)->'orders') item where item->>'id' = prod_id::text)
    then raise exception 'FAIL: completion still in full kitchen pull'; end if;
  raise notice 'OK staff scopes: POS/KDS data, test isolation, kitchen status-only progression';
end $$;
rollback;
