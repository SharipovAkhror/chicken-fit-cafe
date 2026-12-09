begin;
do $$
declare
  token text := public.pos_login('1234', 'checkout-drawer')->>'token';
  original uuid := gen_random_uuid();
  following uuid := gen_random_uuid();
  receipt uuid := gen_random_uuid();
  late_receipt uuid := gen_random_uuid();
  payment_mutation uuid := gen_random_uuid();
  conflict_mutation uuid := gen_random_uuid();
  test_day date := public._business_date(least(now() - interval '5 days', (select min(opened_at) - interval '1 day' from public.shifts)));
  cutoff timestamptz := (test_day + time '18:00') at time zone 'Asia/Samarkand';
  draft jsonb;
  payment jsonb;
  result jsonb;
  snapshot jsonb;
begin
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', original, 'openedAt', cutoff - interval '1 hour', 'initialCash', 10000, 'status', 'open'));
  draft := jsonb_build_object('id', receipt, 'number', '201', 'type', 'takeaway', 'shiftId', original,
    'createdAt', cutoff - interval '30 minutes', 'paymentStatus', 'unpaid', 'status', 'open',
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Tea', 'qty', 1, 'price', 30000)),
    'subtotal', 30000, 'total', 30000);
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', draft);
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', original, 'closedAt', cutoff, 'status', 'closed', 'countedCash', 10000));
  select z_snapshot into snapshot from public.shifts where id = original;
  payment := draft || jsonb_build_object('status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'cash');
  result := public.pos_apply_mutation(token, conflict_mutation, 'order.upsert', payment || jsonb_build_object('paidAt', cutoff));
  if result->'result'->>'ignored' is distinct from 'payment_shift_closed' then
    raise exception 'Expected closed-drawer conflict at cutoff, got %, original drawer expected_cash=%', result,
      public.report_shift(token, original)->>'expected_cash';
  end if;
  if not exists (select 1 from public.applied_mutations a where a.mutation_id = conflict_mutation and a.staff_id is not null
    and a.result->>'order_shift_id' = original::text and a.result->>'amount' = '30000' and a.result->>'method' = 'cash'
    and (a.result->>'paid_at')::timestamptz = cutoff) then raise exception 'Missing rejected tender evidence'; end if;
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', following, 'openedAt', now(), 'initialCash', 20000, 'status', 'open'));
  result := public.pos_apply_mutation(token, conflict_mutation, 'order.upsert', payment || jsonb_build_object('paidAt', cutoff));
  if result->>'duplicate' is distinct from 'true' or result->'result'->>'ignored' is distinct from 'payment_shift_closed'
     or (select payment_status from public.orders where id = receipt) <> 'unpaid' then
    raise exception 'Replayed gap payment was posted to a different drawer';
  end if;
  result := public.pos_apply_mutation(token, payment_mutation, 'order.upsert', payment);
  if result->'result' ? 'ignored' or (select shift_id from public.orders where id = receipt) is distinct from following then
    raise exception 'Legacy checkout without paidAt did not use the current drawer: %', result;
  end if;
  if (public.report_shift(token, following)->>'expected_cash')::int is distinct from 50000
     or (public.report_shift(token, original)->>'expected_cash')::int is distinct from 10000
     or (select z_snapshot from public.shifts where id = original) is distinct from snapshot then
    raise exception 'Cross-shift checkout changed the wrong drawer';
  end if;
  perform public.pos_apply_mutation(token, payment_mutation, 'order.upsert', payment);
  perform public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', payment);
  if (select count(*) from public.order_events where order_id = receipt and type = 'payment_shift_changed'
      and payload->>'order_shift_id' = original::text and payload->>'payment_shift_id' = following::text
      and payload->>'method' = 'cash' and payload->>'amount' = '30000' and payload->>'paid_at' is not null
      and staff_id is not null) <> 1 then raise exception 'Expected one audited cross-shift checkout'; end if;
  -- Backfilled orders can keep their creation business date. A new till still needs today's tender.
  update public.orders set business_date = public._business_date(cutoff) where id = receipt;
  if not exists (select 1 from jsonb_array_elements(public.pos_pull(token, null)->'orders') o
     where o->>'id' = receipt::text and o->>'payment_status' = 'paid') then
    raise exception 'Initial cashier pull omitted recent tender on an older receipt';
  end if;
  result := public.pos_reopen_order(token, receipt, 'Extra item');
  if result->'order'->>'shift_id' is distinct from following::text then raise exception 'Reopen lost the payment drawer'; end if;

  -- An offline till can deliver a complete receipt for the first time after close, without a shift ID.
  result := public.pos_apply_mutation(token, gen_random_uuid(), 'order.upsert', (payment - 'shiftId') ||
    jsonb_build_object('id', late_receipt, 'paidAt', cutoff - interval '1 second'));
  if result->'result' ? 'ignored' or
     (select (z_snapshot->>'expected_cash')::int from public.shifts where id = original) is distinct from 40000 then
    raise exception 'Offline tender actually received before closing was lost: %', result;
  end if;
  if not exists (select 1 from jsonb_array_elements(public.pos_pull(token, now() - interval '1 second')->'orders') o
     where o->>'id' = late_receipt::text and o->>'payment_status' = 'paid') then
    raise exception 'Incremental cashier pull omitted the terminal state of an old receipt';
  end if;
end $$;
rollback;
