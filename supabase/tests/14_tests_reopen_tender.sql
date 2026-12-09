\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions (token_hash, staff_id, device_id, expires_at)
select public._hash_token('reopen-tender-fixture'), id, 'reopen-tender-test', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

insert into public.orders(id, order_number, order_type, items, total_amount, status, payment_status, payment_method,
                          paid_at, created_at, business_date, reopened_at, reopen_paid_amount, reopen_paid_method)
values
  ('14000000-0000-4000-8000-000000000001', '14-a', 'takeaway', '[]', 100000, 'open', 'unpaid', null,
   null, '2026-01-10T01:00:00Z', '2026-01-10', '2026-01-10T02:00:00Z', 100000, 'cash'),
  ('14000000-0000-4000-8000-000000000002', '14-b', 'takeaway', '[]', 0, 'open', 'unpaid', null,
   null, '2026-01-10T01:00:00Z', '2026-01-10', '2026-01-10T02:00:00Z', 0, 'cash'),
  ('14000000-0000-4000-8000-000000000003', '14-c', 'takeaway', '[]', 130000, 'completed', 'paid', 'click_payme',
   '2026-01-10T03:00:00Z', '2026-01-10T01:00:00Z', '2026-01-10', '2026-01-10T02:00:00Z', 100000, 'cash');

set local role anon;
do $$
declare
  token text := 'reopen-tender-fixture';
  payment jsonb := jsonb_build_object('id', '14000000-0000-4000-8000-000000000001', 'number', '14-a', 'type', 'takeaway',
    'status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'click_payme', 'total', 130000,
    'reopenedAt', '2026-01-10T02:00:00Z', 'paidAt', '2026-01-10T03:00:00Z',
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Чай', 'qty', 1, 'price', 130000)));
  report jsonb;
begin
  begin
    perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', payment);
    raise exception 'FAIL: changed tender on reopened order';
  exception when invalid_parameter_value then if sqlerrm <> 'reopen_tender_mismatch' then raise; end if; end;

  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', payment || '{"paymentMethod":"cash"}');
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', payment || '{"id":"14000000-0000-4000-8000-000000000002","number":"14-b"}');

  begin
    perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', payment);
    raise exception 'FAIL: overwrote confirmed tender on reopened order';
  exception when invalid_parameter_value then if sqlerrm <> 'reopen_tender_mismatch' then raise; end if; end;

  report := public.report_sales(token, '2026-01-10', '2026-01-10');
  if (report->'quality'->>'mixed_tender_reopens')::int is distinct from 1 then raise exception 'FAIL: historical mixed tender not flagged'; end if;
end $$;

reset role;
do $$ begin
  if (select payment_method from public.orders where id = '14000000-0000-4000-8000-000000000001') is distinct from 'cash'
     or (select payment_method from public.orders where id = '14000000-0000-4000-8000-000000000002') is distinct from 'click_payme'
  then raise exception 'FAIL: original tender or zero-prepaid exception not saved'; end if;
  raise notice 'OK reopened payments: original tender, zero-prepaid exception, historical warning';
end $$;
rollback;
