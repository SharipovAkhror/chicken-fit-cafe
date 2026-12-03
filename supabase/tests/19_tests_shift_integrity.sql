begin;
-- Both scenarios require their own current drawer. Earlier suites commit cash activity at now().
truncate table public.shifts cascade;
savepoint empty_drawer;
do $$
declare
  token text := public.pos_login('1234', 'shift-integrity-cashier')->>'token';
  shift_id uuid := gen_random_uuid();
  next_shift_id uuid := gen_random_uuid();
  receipt uuid := gen_random_uuid();
  sale jsonb;
  report jsonb;
  reopen_result jsonb;
  result jsonb;
  reopened_at timestamptz;
  cutoff timestamptz := now();
begin
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', shift_id, 'openedAt', cutoff - interval '1 minute', 'initialCash', 10000, 'status', 'open'));
  sale := jsonb_build_object('id', receipt, 'number', '190', 'type', 'takeaway',
    'createdAt', cutoff - interval '1 second', 'status', 'completed', 'paymentStatus', 'paid',
    'paymentMethod', 'cash', 'paidAt', cutoff - interval '1 second', 'shiftId', shift_id,
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Чай', 'qty', 1, 'price', 30000)),
    'subtotal', 30000, 'total', 30000);
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', sale);

  reopen_result := public.pos_reopen_order(token, receipt, 'Дозаказ');
  if not (reopen_result ? 'order') then raise exception 'Expected a reopened order: %', reopen_result; end if;
  reopened_at := (reopen_result->'order'->>'reopened_at')::timestamptz;
  report := public.report_shift(token, shift_id);
  if (report->>'expected_cash')::integer is distinct from 40000 then
    raise exception 'Reopening dropped the retained cash from the drawer: %', report;
  end if;
  if (report->>'retained_cash')::integer is distinct from 30000 or (report->>'cash_revenue')::integer is distinct from 0 then
    raise exception 'The retained cash was not separated from completed sales: %', report;
  end if;
  result := public.pos_apply_mutation(token, gen_random_uuid(), 'order.cancel', jsonb_build_object('id', receipt));
  if result->'result'->>'ignored' is distinct from 'stale_cancel' then
    raise exception 'Queued cancellation did not detect a newer reopen: %', result;
  end if;
  result := public.pos_apply_mutation(token, gen_random_uuid(), 'order.cancel',
    jsonb_build_object('id', receipt, 'reopenedAt', reopened_at));
  if result->'result'->>'ignored' is distinct from 'refund_required' then
    raise exception 'Cancellation was allowed without refund confirmation: %', result;
  end if;

  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', shift_id, 'closedAt', cutoff, 'status', 'closed', 'countedCash', 40000));
  select z_snapshot into report from public.shifts where id = shift_id;
  if (report->>'expected_cash')::integer is distinct from 40000
     or (report->>'retained_cash')::integer is distinct from 30000 then
    raise exception 'Closing the shift dropped the retained cash: %', report;
  end if;
  result := public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', shift_id, 'closedAt', cutoff, 'status', 'closed', 'countedCash', 41000));
  if result->'result'->>'ignored' is distinct from 'shift_count_conflict'
     or (select counted_cash from public.shifts where id = shift_id) is distinct from 40000 then
    raise exception 'A different count after closing was silently accepted: %', result;
  end if;
  result := public.pos_refund_reopened_order(token, receipt, reopened_at, 'Гость ушёл');
  if result->>'error' is distinct from 'shift_closed' then raise exception 'Refund was posted without an active drawer: %', result; end if;

  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', next_shift_id, 'openedAt', cutoff, 'initialCash', 60000, 'status', 'open'));
  result := public.pos_refund_reopened_order(token, receipt, reopened_at - interval '1 second', 'Гость ушёл');
  if result->>'error' is distinct from 'receipt_changed' then
    raise exception 'Refund accepted a stale receipt generation: %', result;
  end if;
  result := public.pos_refund_reopened_order(token, receipt, reopened_at, 'Гость ушёл');
  if result->'order'->>'status' is distinct from 'cancelled'
     or result->'order'->>'reopen_refund_shift_id' is distinct from next_shift_id::text then
    raise exception 'Refund did not close the receipt or use the current drawer: %', result;
  end if;
  if public.pos_refund_reopened_order(token, receipt, reopened_at, 'Гость ушёл') is distinct from result then
    raise exception 'The same confirmation did not return the recorded refund';
  end if;
  if (select count(*) from public.order_events where order_id = receipt and type = 'refund_confirmed'
      and payload->>'amount' = '30000' and payload->>'method' = 'cash' and payload->>'shift_id' = next_shift_id::text) <> 1 then
    raise exception 'Expected exactly one audited cash refund';
  end if;
  report := public.report_shift(token, next_shift_id);
  if (report->>'expected_cash')::integer is distinct from 30000 or (report->>'refunded_cash')::integer is distinct from 30000
     or (report->>'total_revenue')::integer is distinct from 0 then
    raise exception 'The new drawer did not deduct the refund: %', report;
  end if;
  report := public.report_shift(token, shift_id);
  if (report->>'expected_cash')::integer is distinct from 40000 then
    raise exception 'The later refund changed the original drawer: %', report;
  end if;
end $$;

rollback to savepoint empty_drawer;
do $$
declare
  token text := public.pos_login('1234', 'shift-integrity-offline')->>'token';
  drawer uuid := gen_random_uuid();
  receipt uuid := gen_random_uuid();
  sale jsonb;
  report jsonb;
  result jsonb;
  cutoff timestamptz;
  local_now timestamp := now() at time zone 'Asia/Samarkand';
  opens_at timestamptz := greatest(
    now() - interval '1 hour',
    (local_now::date + case when local_now::time >= time '23:00' then time '23:00' else time '00:00' end)
      at time zone 'Asia/Samarkand'
  );
begin
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', drawer, 'openedAt', opens_at, 'initialCash', 10000, 'status', 'open'));
  sale := jsonb_build_object('id', receipt, 'number', '191', 'type', 'takeaway',
    'createdAt', opens_at, 'status', 'completed', 'paymentStatus', 'paid',
    'paymentMethod', 'cash', 'paidAt', greatest(opens_at, now() - interval '20 minutes'),
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Чай', 'qty', 1, 'price', 30000)),
    'subtotal', 30000, 'total', 30000);
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', sale);
  result := public.pos_reopen_order(token, receipt, 'Дозаказ');
  if result->'order'->>'shift_id' is distinct from drawer::text then
    raise exception 'Offline receipt inside the active shift could not be reopened: %', result;
  end if;
  cutoff := clock_timestamp() + interval '10 seconds';
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', drawer, 'closedAt', cutoff, 'status', 'closed', 'countedCash', 50000));
  sale := sale || jsonb_build_object('reopenedAt', result->'order'->>'reopened_at', 'shiftId', drawer,
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Чай', 'qty', 1, 'price', 40000)),
    'subtotal', 40000, 'total', 40000);
  result := public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert',
    sale || jsonb_build_object('paidAt', cutoff + interval '1 second'));
  if result->'result'->>'ignored' is distinct from 'reopen_shift_closed' then
    raise exception 'Post-close settlement hit the old drawer: %', result;
  end if;
  result := public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert',
    sale || jsonb_build_object('paidAt', cutoff - interval '1 second'));
  if result->'result' ? 'ignored' then raise exception 'In-shift offline payment was lost: %', result; end if;
  select z_snapshot into report from public.shifts where id = drawer;
  if (report->>'expected_cash')::integer is distinct from 50000
     or (report->>'retained_cash')::integer is distinct from 0
     or (report->'top_items'->0->>'revenue')::integer is distinct from 40000 then
    raise exception 'Late payment did not refresh the closed drawer and its items: %', report;
  end if;
end $$;
rollback;
