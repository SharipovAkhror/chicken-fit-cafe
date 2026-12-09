begin;
do $$
declare
  till_a text := public.pos_login('1234', 'manual-close-a')->>'token';
  till_b text := public.pos_login('1234', 'manual-close-b')->>'token';
  drawer uuid := gen_random_uuid();
  earlier_receipt uuid := gen_random_uuid();
  latest_receipt uuid := gen_random_uuid();
  stale_id uuid := gen_random_uuid();
  close_id uuid := gen_random_uuid();
  test_day date := public._business_date(least(now() - interval '5 days', (select min(opened_at) - interval '1 day' from public.shifts)));
  paid_at timestamptz := (test_day + time '18:00') at time zone 'Asia/Samarkand';
  final_close_at timestamptz := paid_at + interval '1 second';
  payment jsonb;
  close_request jsonb;
  open_drawer jsonb;
  conflict jsonb;
  result jsonb;
  report jsonb;
  snapshot jsonb;
begin
  perform public.pos_apply_mutation(till_a, gen_random_uuid(), 'shift.upsert', jsonb_build_object(
    'id', drawer, 'openedAt', paid_at - interval '1 hour', 'initialCash', 10000, 'status', 'open'));
  payment := jsonb_build_object('id', earlier_receipt, 'number', '211', 'type', 'takeaway', 'shiftId', drawer,
    'createdAt', paid_at - interval '30 minutes', 'paymentStatus', 'paid', 'paymentMethod', 'cash', 'status', 'completed',
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Tea', 'qty', 1, 'price', 30000)),
    'subtotal', 30000, 'total', 30000);
  perform public.pos_apply_mutation(till_b, gen_random_uuid(), 'order.upsert',
    payment || jsonb_build_object('paidAt', paid_at - interval '1 minute'));
  perform public.pos_apply_mutation(till_b, gen_random_uuid(), 'order.upsert',
    payment || jsonb_build_object('id', latest_receipt, 'number', '212', 'paidAt', paid_at));
  if (select count(*) from public.orders o where o.id in (earlier_receipt, latest_receipt)
      and o.shift_id = drawer and o.payment_status = 'paid' and o.payment_method = 'cash') <> 2 then
    raise exception 'Till B did not post both receipts to the open drawer';
  end if;
  select to_jsonb(s) into open_drawer from public.shifts s where s.id = drawer;

  close_request := jsonb_build_object('id', drawer, 'status', 'closed', 'countedCash', 10000, 'closedAt', paid_at);
  result := public.pos_apply_mutation(till_a, gen_random_uuid(), 'shift.upsert',
    close_request || jsonb_build_object('closedAt', paid_at - interval '1 minute'));
  if result->'result'->>'payment_count' is distinct from '2'
     or (result->'result'->>'last_paid_at')::timestamptz is distinct from paid_at then
    raise exception 'Earlier cutoff should count both blocking receipts and return the latest payment: %', result;
  end if;
  result := public.pos_apply_mutation(till_a, stale_id, 'shift.upsert', close_request);
  conflict := jsonb_build_object('id', drawer, 'ignored', 'shift_close_before_payment', 'payment_count', 1,
    'last_paid_at', paid_at, 'requested_closed_at', paid_at, 'counted_cash', 10000);
  if result is distinct from jsonb_build_object('duplicate', false, 'result', conflict)
     or not exists (select 1 from public.applied_mutations a
       where a.mutation_id = stale_id and a.kind = 'shift.upsert' and a.staff_id is not null and a.result = conflict) then
    raise exception 'Cutoff equal to paid_at should persist one blocking receipt: %', result;
  end if;
  if (select to_jsonb(s) from public.shifts s where s.id = drawer) is distinct from open_drawer then
    raise exception 'Rejected close changed the drawer';
  end if;
  report := public.report_shift(till_a, drawer);
  if report->>'expected_cash' is distinct from '70000' or report->>'counted_cash' is not null
     or report->>'orders_count' is distinct from '2' then
    raise exception 'Open drawer should show both payments and no counted cash: %', report;
  end if;

  -- Model the receipt reopened in its original window, before this historical close was queued.
  insert into public.order_events(order_id, type, payload, staff_id)
  select o.id, 'reopened', jsonb_build_object('amount', o.total_amount, 'method', o.payment_method, 'paid_at', o.paid_at),
    (public._session_staff(till_b)).id from public.orders o where o.id = latest_receipt;
  update public.orders set payment_status = 'unpaid', status = 'open', reopened_at = final_close_at,
    reopen_paid_amount = total_amount, reopen_paid_method = payment_method, payment_method = null, paid_at = null
    where id = latest_receipt;
  result := public.pos_apply_mutation(till_a, gen_random_uuid(), 'shift.upsert', close_request);
  if result->'result' is distinct from conflict then
    raise exception 'Reopening should preserve the cutoff evidence for retained cash: %', result;
  end if;

  close_request := close_request || jsonb_build_object('closedAt', final_close_at, 'countedCash', 69000);
  result := public.pos_apply_mutation(till_a, close_id, 'shift.upsert', close_request);
  if result is distinct from jsonb_build_object('duplicate', false, 'result', jsonb_build_object('id', drawer)) then
    raise exception 'Fresh close strictly after the latest payment failed: %', result;
  end if;
  select s.z_snapshot into snapshot from public.shifts s where s.id = drawer and s.status = 'closed'
    and s.closed_at = final_close_at and s.counted_cash = 69000;
  report := public.report_shift(till_a, drawer);
  if snapshot is distinct from report or report->>'expected_cash' is distinct from '70000'
     or report->>'counted_cash' is distinct from '69000' or report->>'orders_count' is distinct from '1'
     or report->>'retained_cash' is distinct from '30000' then
    raise exception 'Later close should snapshot the authoritative drawer totals and count: %, %', report, snapshot;
  end if;
  result := public.pos_apply_mutation(till_a, stale_id, 'shift.upsert', close_request);
  if result is distinct from jsonb_build_object('duplicate', true, 'result', conflict) then
    raise exception 'Retry of stale mutation ID should return its original evidence: %', result;
  end if;
  result := public.pos_apply_mutation(till_a, close_id, 'shift.upsert', close_request);
  if result is distinct from jsonb_build_object('duplicate', true, 'result', jsonb_build_object('id', drawer))
     or (select s.z_snapshot from public.shifts s where s.id = drawer) is distinct from snapshot then
    raise exception 'Retry of successful close should retain the snapshot: %', result;
  end if;
end $$;
rollback;
