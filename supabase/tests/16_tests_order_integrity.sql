\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token(token), staff.id, token, now() + interval '1 hour'
from (select id from public.staff where role='cashier' and is_active and not is_test limit 1) staff
cross join (values ('order-integrity-till'), ('order-integrity-second-device')) devices(token);

insert into public.shifts(id, number, business_date, opened_at, cashier_name, status)
values ('16000000-0000-4000-8000-000000000000', 16000, current_date, now(), 'Тест', 'open');

set local role anon;
do $$
declare
  first_till text := 'order-integrity-till';
  second_device text := 'order-integrity-second-device';
  paid_id uuid := '16000000-0000-4000-8000-000000000001';
  cancelled_id uuid := '16000000-0000-4000-8000-000000000002';
  first_payment_id uuid := gen_random_uuid();
  draft jsonb := jsonb_build_object(
    'id', paid_id, 'number', '16-1', 'type', 'takeaway', 'shiftId', '16000000-0000-4000-8000-000000000000',
    'status', 'open', 'paymentStatus', 'unpaid', 'total', 20000,
    'items', jsonb_build_array(jsonb_build_object('id','tea','name','Чай','qty',1,'price',20000)));
  payment jsonb := draft || jsonb_build_object('status','completed','paymentStatus','paid','paymentMethod','cash',
    'paidAt', now(), 'cashReceived', 25000, 'changeAmount', 5000);
  other_payment jsonb := payment || jsonb_build_object('paymentMethod','click_payme','total',31000,'paidAt',now() + interval '10 minutes',
    'items',jsonb_build_array(jsonb_build_object('id','tea','name','Чай','qty',1,'price',31000)));
  report jsonb;
  reply jsonb;
  reopened text;
begin
  perform public.pos_apply_mutation(first_till, gen_random_uuid(), 'order.upsert', draft);
  perform public.pos_apply_mutation(first_till, first_payment_id, 'order.upsert', payment);
  reply := public.pos_apply_mutation(first_till, first_payment_id, 'order.upsert', payment);
  if (reply->>'duplicate')::boolean is distinct from true then raise exception 'FAIL: identical payment retry: %', reply; end if;

  reply := public.pos_apply_mutation(second_device, gen_random_uuid(), 'order.upsert', other_payment);
  if reply->'result'->>'ignored' is distinct from 'already_paid' then raise exception 'FAIL: rewrote first accepted payment: %', reply; end if;
  report := public.report_shift(first_till, '16000000-0000-4000-8000-000000000000');
  if (report->>'cash_revenue')::int is distinct from 20000 or (report->>'click_revenue')::int is distinct from 0 then
    raise exception 'FAIL: wrong tender or amount reached shift report: %', report;
  end if;

  reply := public.pos_reopen_order(first_till, paid_id, 'Добавить позиции');
  reopened := reply->'order'->>'reopened_at';
  if reopened is null then raise exception 'FAIL: legitimate reopen: %', reply; end if;
  reply := public.pos_apply_mutation(second_device, gen_random_uuid(), 'order.upsert', draft || '{"total":31000}');
  if reply->'result'->>'ignored' is distinct from 'stale_draft' then raise exception 'FAIL: pre-reopen draft won: %', reply; end if;
  reply := public.pos_apply_mutation(second_device, gen_random_uuid(), 'order.upsert', other_payment);
  if reply->'result'->>'ignored' is distinct from 'stale_payment' then raise exception 'FAIL: pre-reopen payment won: %', reply; end if;
  reply := public.pos_apply_mutation(first_till, gen_random_uuid(), 'order.upsert', payment || jsonb_build_object('reopenedAt',reopened));
  if reply->'result' ? 'ignored' then raise exception 'FAIL: ordinary re-payment should succeed: %', reply; end if;

  perform public.pos_apply_mutation(first_till, gen_random_uuid(), 'order.upsert', draft || jsonb_build_object('id',cancelled_id,'number','16-2'));
  perform public.pos_apply_mutation(first_till, gen_random_uuid(), 'order.cancel', jsonb_build_object('id',cancelled_id,'reason','Гость ушёл'));
  reply := public.pos_apply_mutation(second_device, gen_random_uuid(), 'order.upsert', payment || jsonb_build_object('id',cancelled_id,'number','16-2'));
  if reply->'result'->>'ignored' is distinct from 'cancelled' then raise exception 'FAIL: late payment changed cancelled receipt: %', reply; end if;
end $$;

reset role;
do $$ begin
  if not exists (select 1 from public.orders where id='16000000-0000-4000-8000-000000000001'
    and payment_status='paid' and payment_method='cash' and total_amount=20000 and cash_received=25000 and change_amount=5000) then
    raise exception 'FAIL: confirmed receipt fields';
  end if;
  if (select line_total from public.order_items where order_id='16000000-0000-4000-8000-000000000001') is distinct from 20000 then
    raise exception 'FAIL: confirmed receipt line changed';
  end if;
  if not exists (select 1 from public.orders where id='16000000-0000-4000-8000-000000000002'
    and status='cancelled' and payment_status='unpaid' and paid_at is null) then raise exception 'FAIL: cancelled receipt fields'; end if;
  raise notice 'OK order integrity: payment retry, first payment wins, reopen revisions, cancelled receipt';
end $$;
rollback;
