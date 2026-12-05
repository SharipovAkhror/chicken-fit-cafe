\set ON_ERROR_STOP 1
begin;

do $$
declare
  till_a text := public.pos_login('1234', 'refund-recount-a')->>'token';
  till_b text := public.pos_login('1234', 'refund-recount-b')->>'token';
  original_drawer uuid := gen_random_uuid();
  current_drawer uuid := gen_random_uuid();
  cash_order uuid := gen_random_uuid();
  click_order uuid := gen_random_uuid();
  stale_mutation uuid := gen_random_uuid();
  opened_at timestamptz := clock_timestamp();
  reopened_at timestamptz := '2026-02-08 21:10+05';
  confirmed_at timestamptz;
  requested_close jsonb;
  conflict jsonb;
  result jsonb;
  summary jsonb;
begin
  insert into public.shifts(id, number, business_date, opened_at, closed_at, cashier_name, initial_cash, counted_cash, status, source)
  values (original_drawer, 27001, '2026-02-08', '2026-02-08 17:00+05', '2026-02-08 23:00+05',
          'Refund fixture', 60000, 90000, 'closed', 'pos'),
         (current_drawer, 27002, public._business_date(opened_at), opened_at, null,
          'Refund fixture', 60000, null, 'open', 'pos');
  insert into public.orders(id, order_number, order_type, items, total_amount, payment_status, status, source,
    created_at, business_date, shift_id, reopened_at, reopen_paid_method, reopen_paid_amount)
  values (cash_order, '27-a', 'takeaway', '[]', 30000, 'unpaid', 'open', 'legacy_rescue',
          '2026-02-08 21:00+05', '2026-02-08', original_drawer, reopened_at, 'cash', 30000),
         (click_order, '27-b', 'takeaway', '[]', 20000, 'unpaid', 'open', 'pos',
          '2026-02-08 21:00+05', '2026-02-08', original_drawer, reopened_at, 'click_payme', 20000);

  -- The disconnected till counts its cash before the other till confirms a refund.
  requested_close := jsonb_build_object('id', current_drawer, 'status', 'closed',
    'closedAt', clock_timestamp(), 'countedCash', 60000);
  result := public.pos_refund_reopened_order(till_b, cash_order, reopened_at, 'Cash refund');
  if result->'order'->>'reopen_refund_shift_id' is distinct from current_drawer::text then
    raise exception 'FAIL: cash refund did not reach the current drawer';
  end if;
  confirmed_at := (result->'order'->>'updated_at')::timestamptz;
  conflict := jsonb_build_object('id', current_drawer, 'ignored', 'shift_close_before_payment',
    'payment_count', 0, 'last_paid_at', null, 'refund_count', 1, 'last_refund_at', confirmed_at,
    'requested_closed_at', (requested_close->>'closedAt')::timestamptz, 'counted_cash', 60000);
  result := public.pos_apply_mutation(till_a, stale_mutation, 'shift.upsert', requested_close);
  if result is distinct from jsonb_build_object('duplicate', false, 'result', conflict)
     or not exists (select 1 from public.applied_mutations m where m.mutation_id = stale_mutation and m.result = conflict)
     or not exists (select 1 from public.shifts where id = current_drawer and status = 'open' and counted_cash is null) then
    raise exception 'FAIL: the later cash refund did not block stale closing: %', result;
  end if;
  result := public.pos_apply_mutation(till_a, gen_random_uuid(), 'shift.upsert',
    requested_close || jsonb_build_object('closedAt', confirmed_at));
  if result->'result'->>'refund_count' is distinct from '1' then
    raise exception 'FAIL: close at the exact refund timestamp excluded the refund from the cutoff: %', result;
  end if;

  -- A non-cash refund after the new count does not change the drawer's physical balance.
  requested_close := requested_close || jsonb_build_object('closedAt', clock_timestamp(), 'countedCash', 30000);
  result := public.pos_refund_reopened_order(till_b, click_order, reopened_at, 'Click refund');
  if result->'order'->>'reopen_refund_shift_id' is distinct from current_drawer::text then
    raise exception 'FAIL: Click refund did not reach the current drawer';
  end if;
  result := public.pos_apply_mutation(till_a, gen_random_uuid(), 'shift.upsert', requested_close);
  summary := public.report_shift(till_a, current_drawer);
  if result is distinct from jsonb_build_object('duplicate', false, 'result', jsonb_build_object('id', current_drawer))
     or (select z_snapshot from public.shifts where id = current_drawer) is distinct from summary
     or summary->>'expected_cash' is distinct from '30000' or summary->>'counted_cash' is distinct from '30000'
     or summary->>'refunded_cash' is distinct from '30000'
     or (public.report_shift(till_a, original_drawer)->>'expected_cash') is distinct from '90000' then
    raise exception 'FAIL: fresh count or refund attribution in the Z report: %, %', result, summary;
  end if;
  result := public.pos_apply_mutation(till_a, stale_mutation, 'shift.upsert', requested_close);
  if result is distinct from jsonb_build_object('duplicate', true, 'result', conflict) then
    raise exception 'FAIL: stale mutation retry lost the original recount evidence: %', result;
  end if;
  raise notice 'OK refund recount: stale and equal cutoffs rejected, fresh cash count confirmed, retries retain evidence';
end $$;

rollback;
