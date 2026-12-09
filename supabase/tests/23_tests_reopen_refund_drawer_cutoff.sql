begin;
do $$
declare
  till text := public.pos_login('1234', 'reopen-refund-drawer-cutoff')->>'token';
  old_drawer uuid := gen_random_uuid();
  future_drawer uuid := gen_random_uuid();
  current_drawer uuid := gen_random_uuid();
  paid_receipt uuid := gen_random_uuid();
  reopened_receipt uuid := gen_random_uuid();
  current_receipt uuid := gen_random_uuid();
  old_opened timestamptz := '2025-02-05 23:00:00+05';
  old_reopened timestamptz := old_opened + interval '1 hour';
  current_opened timestamptz;
  sale jsonb;
  result jsonb;
  report jsonb;
begin
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', old_drawer, 'openedAt', old_opened, 'initialCash', 10000, 'status', 'open'));
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', future_drawer, 'openedAt', clock_timestamp() + interval '1 day', 'status', 'open'));
  sale := jsonb_build_object('number', '231', 'type', 'takeaway', 'shiftId', old_drawer,
    'createdAt', old_opened + interval '1 minute', 'paidAt', old_opened + interval '2 minutes',
    'status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'cash', 'subtotal', 30000, 'total', 30000,
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Tea', 'qty', 1, 'price', 30000)));
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale || jsonb_build_object('id', paid_receipt));
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale || jsonb_build_object('id', reopened_receipt));

  -- Model a receipt reopened before the scheduled cutoff, with the scheduler still pending.
  update public.orders set payment_status = 'unpaid', status = 'open', reopened_at = old_reopened,
    reopen_paid_amount = total_amount, reopen_paid_method = payment_method, payment_method = null, paid_at = null
    where id = reopened_receipt;
  if not exists (select 1 from public.shifts where id = old_drawer and status = 'open' and closed_at is null
      and public._tender_cutoff(shifts, true) = '2025-02-06 06:00:00+05') then
    raise exception 'Expected a stale after-hours drawer with a 06:00 cutoff';
  end if;

  result := public.pos_reopen_order(till, paid_receipt, 'Extra items');
  if result->>'error' is distinct from 'shift_closed'
     or not exists (select 1 from public.orders where id = paid_receipt and payment_status = 'paid')
     or exists (select 1 from public.order_events where order_id = paid_receipt and type = 'reopened') then
    raise exception 'Reopen accepted the expired drawer or changed the paid receipt: %', result;
  end if;
  result := public.pos_refund_reopened_order(till, reopened_receipt, old_reopened, 'Guest left');
  if result->>'error' is distinct from 'shift_closed'
     or not exists (select 1 from public.orders where id = reopened_receipt and status = 'open' and reopen_refund_shift_id is null)
     or exists (select 1 from public.order_events where order_id = reopened_receipt and type in ('cancelled', 'refund_confirmed')) then
    raise exception 'Refund accepted an expired or future drawer, or changed the receipt: %', result;
  end if;

  current_opened := clock_timestamp();
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', current_drawer, 'openedAt', current_opened, 'initialCash', 60000, 'status', 'open'));
  result := public.pos_reopen_order(till, paid_receipt, 'Extra items');
  if result->>'error' is distinct from 'shift_closed' then
    raise exception 'Reopen moved paid tender to a different drawer: %', result;
  end if;
  result := public.pos_refund_reopened_order(till, reopened_receipt, old_reopened, 'Guest left');
  if result->'order'->>'status' is distinct from 'cancelled'
     or result->'order'->>'reopen_refund_shift_id' is distinct from current_drawer::text
     or result->'order'->>'shift_id' is distinct from old_drawer::text then
    raise exception 'Refund did not use the active drawer and retain the original attribution: %', result;
  end if;

  report := public.report_shift(till, old_drawer);
  if report->>'retained_cash' is distinct from '30000' or report->>'refunded_cash' is distinct from '0' then
    raise exception 'Refund changed the original drawer: %', report;
  end if;
  report := public.report_shift(till, current_drawer);
  if report->>'expected_cash' is distinct from '30000' or report->>'refunded_cash' is distinct from '30000' then
    raise exception 'Refund did not reduce the active drawer cash: %', report;
  end if;

  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale || jsonb_build_object(
    'id', current_receipt, 'shiftId', current_drawer, 'createdAt', current_opened, 'paidAt', current_opened));
  update public.orders set shift_id = null where id = current_receipt;
  if public.pos_reopen_order(till, current_receipt, 'Extra items')->'order'->>'shift_id' is distinct from current_drawer::text then
    raise exception 'Reopen did not recover the current drawer for an unlinked paid receipt';
  end if;

  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', current_drawer, 'closedAt', clock_timestamp(), 'status', 'closed'));
  if not exists (select 1 from public.shifts where id = current_drawer and status = 'closed')
     or public.pos_refund_reopened_order(till, reopened_receipt, old_reopened, 'Guest left') is distinct from result
     or (select count(*) from public.order_events where order_id = reopened_receipt and type = 'refund_confirmed'
      and payload->>'amount' = '30000' and payload->>'method' = 'cash'
      and payload->>'shift_id' = current_drawer::text) <> 1 then
    raise exception 'Refund retry after close did not return the same recorded result and audit';
  end if;
end $$;
rollback;
