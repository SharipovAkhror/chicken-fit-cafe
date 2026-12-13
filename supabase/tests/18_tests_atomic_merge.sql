\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('atomic-merge-till'), id, 'atomic-merge-till', now() + interval '1 hour'
from public.staff where role='cashier' and is_active and not is_test limit 1;

-- The paid fixture must use a drawer even when the test runs in the overnight cutoff gap.
insert into public.shifts(id, number, business_date, opened_at, cashier_name, status)
values ('18000000-0000-4000-8000-000000000000', 18000, public._business_date(now()), now(), 'Тест', 'open');

set local role anon;
do $$
declare
  token text := 'atomic-merge-till';
  source_id uuid := '18000000-0000-4000-8000-000000000001';
  target_id uuid := '18000000-0000-4000-8000-000000000002';
  paid_id uuid := '18000000-0000-4000-8000-000000000003';
  merge_id uuid := gen_random_uuid();
  source_items jsonb := '[{"id":"tea","name":"Чай","qty":1,"price":10000}]';
  target_items jsonb := '[{"id":"rice","name":"Рис","qty":1,"price":20000}]';
  draft jsonb := '{"type":"takeaway","status":"open","paymentStatus":"unpaid"}';
  merger jsonb;
  reply jsonb;
begin
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert',
    draft || jsonb_build_object('id',source_id,'number','18-1','items',source_items,'total',10000));
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert',
    draft || jsonb_build_object('id',target_id,'number','18-2','items',target_items,'total',20000));
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert',
    draft || jsonb_build_object('id',paid_id,'number','18-3','items',source_items,'total',10000,
      'status','completed','paymentStatus','paid','paymentMethod','cash',
      'shiftId','18000000-0000-4000-8000-000000000000','paidAt',now()));
  merger := draft || jsonb_build_object('id',target_id,'sourceId',source_id,'reason','Объединён со столом 2',
    'sourceItems',source_items,'targetItems',target_items,'sourceTotal',10000,'targetTotal',20000,
    'items',target_items || source_items,'total',30000);

  reply := public.pos_apply_mutation(token, gen_random_uuid(), 'order.merge', merger || jsonb_build_object('sourceId',paid_id));
  if reply->'result'->>'ignored' is distinct from 'merge_conflict' then raise exception 'FAIL: paid source was merged: %', reply; end if;
  reply := public.pos_apply_mutation(token, gen_random_uuid(), 'order.merge', merger || '{"targetTotal":10000}');
  if reply->'result'->>'ignored' is distinct from 'merge_conflict' then raise exception 'FAIL: stale cart was merged: %', reply; end if;

  begin
    perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.merge',
      merger || '{"items":[{"id":"tea","name":"Чай","qty":501,"price":10000}]}');
    raise exception 'FAIL: invalid item accepted';
  exception when check_violation then null;
  end;

  reply := public.pos_apply_mutation(token, merge_id, 'order.merge', merger);
  if reply->'result' ? 'ignored' or (reply->>'duplicate')::boolean is distinct from false then raise exception 'FAIL: merge failed: %', reply; end if;
  reply := public.pos_apply_mutation(token, merge_id, 'order.merge', merger);
  if (reply->>'duplicate')::boolean is distinct from true then raise exception 'FAIL: merge retry repeated the operation: %', reply; end if;
end $$;

reset role;
do $$ begin
  if not exists (select 1 from public.orders where id='18000000-0000-4000-8000-000000000001'
      and status='cancelled' and payment_status='unpaid') then raise exception 'FAIL: source was not cancelled'; end if;
  if not exists (select 1 from public.orders where id='18000000-0000-4000-8000-000000000002'
      and status='open' and total_amount=30000 and jsonb_array_length(items)=2) then raise exception 'FAIL: target cart not saved'; end if;
  if not exists (select 1 from public.orders where id='18000000-0000-4000-8000-000000000003'
      and status='completed' and payment_status='paid' and total_amount=10000) then raise exception 'FAIL: paid source changed'; end if;
  if (select count(*) from public.order_events where order_id='18000000-0000-4000-8000-000000000001' and type='merged') <> 1 then
    raise exception 'FAIL: merge audit was not exactly once';
  end if;
  raise notice 'OK merge: stale, paid and invalid order rejected; one atomic update and audit; retry safe';
end $$;
rollback;
