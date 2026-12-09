begin;
do $$
declare
  till text := public.pos_login('1234', 'scheduled-drawer')->>'token';
  st public.staff := public._session_staff(till);
  cutoff timestamptz := '2025-02-05T23:00:00+05:00';
  drawer uuid := gen_random_uuid();
  night uuid := gen_random_uuid();
  historical uuid := gen_random_uuid();
  preserved uuid := gen_random_uuid();
  conflict_id uuid := gen_random_uuid();
  receipt uuid;
  sale jsonb;
  outcome jsonb;
  evidence jsonb;
  snapshot jsonb;
  rolled boolean;
begin
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', drawer, 'openedAt', cutoff - interval '6 hours', 'initialCash', 10000, 'status', 'open'));
  sale := jsonb_build_object('number', '221', 'type', 'takeaway', 'shiftId', drawer,
    'createdAt', cutoff - interval '1 minute', 'status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'cash',
    'subtotal', 30000, 'total', 30000, 'items', jsonb_build_array(jsonb_build_object('id','tea','name','Tea','qty',1,'price',30000)));

  foreach rolled in array array[false, true] loop
    if rolled then perform public._roll_operational_shift(st, cutoff); end if;
    receipt := gen_random_uuid();
    outcome := public.pos_apply_mutation(till, conflict_id, 'order.upsert',
      sale || jsonb_build_object('id', receipt, 'paidAt', cutoff));
    if outcome->'result'->>'ignored' is distinct from 'payment_shift_closed'
       or outcome->'result'->>'order_shift_id' is distinct from drawer::text
       or (outcome->'result'->>'paid_at')::timestamptz is distinct from cutoff
       or outcome->'result'->>'amount' is distinct from '30000' or outcome->'result'->>'method' is distinct from 'cash'
       or exists (select 1 from public.orders where id = receipt) then
      raise exception 'Incorrect boundary decision or evidence, rolled=%: %', rolled, outcome;
    end if;
    evidence := outcome->'result';
    outcome := public.pos_apply_mutation(till, conflict_id, 'order.upsert', sale || jsonb_build_object('id',receipt,'paidAt',cutoff));
    if outcome is distinct from jsonb_build_object('duplicate', true, 'result', evidence) then
      raise exception 'Boundary conflict changed on replay: %', outcome;
    end if;
    conflict_id := gen_random_uuid();
    outcome := public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', (sale - 'shiftId') ||
      jsonb_build_object('id', gen_random_uuid(), 'createdAt', cutoff + interval '1 second', 'paidAt', cutoff + interval '2 seconds'));
    if outcome->'result'->>'ignored' is distinct from 'payment_shift_closed' then
      raise exception 'Post-cutoff offline receipt lost its gap evidence, rolled=%: %', rolled, outcome;
    end if;
    receipt := gen_random_uuid();
    perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert',
      sale || jsonb_build_object('id', receipt, 'paidAt', cutoff - interval '1 microsecond'));
    if not exists (select 1 from public.orders where id = receipt and shift_id = drawer and payment_status = 'paid') then
      raise exception 'Lost tender immediately before cutoff, rolled=%', rolled;
    end if;
  end loop;
  select z_snapshot into snapshot from public.shifts where id = drawer and closed_at = cutoff;
  if snapshot is distinct from public.report_shift(till, drawer) or snapshot->>'expected_cash' is distinct from '70000' then
    raise exception 'Closed drawer snapshot missed the delayed tender: %', snapshot;
  end if;

  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', night, 'openedAt', cutoff, 'status', 'open'));
  receipt := gen_random_uuid();
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert',
    sale || jsonb_build_object('id', receipt, 'paidAt', cutoff));
  if not exists (select 1 from public.orders where id = receipt and shift_id = night) then
    raise exception 'Manual drawer opened at 23:00 did not receive tender at 23:00';
  end if;
  outcome := public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale ||
    jsonb_build_object('id', gen_random_uuid(), 'shiftId', night, 'createdAt', cutoff, 'paidAt', cutoff + interval '7 hours'));
  if outcome->'result'->>'ignored' is distinct from 'payment_shift_closed' then
    raise exception 'After-hours drawer accepted 06:00 tender: %', outcome;
  end if;
  perform public._roll_operational_shift(st, cutoff + interval '7 hours');
  snapshot := public.report_shift(till, night);
  if not exists (select 1 from public.shifts where id = night and closed_at = cutoff + interval '7 hours'
      and z_snapshot = snapshot) then raise exception 'Wrong after-hours cutoff or snapshot'; end if;

  -- Restoring historical receipts must retain recorded cash, including a subsequently reopened receipt.
  cutoff := cutoff + interval '2 days';
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', historical, 'openedAt', cutoff - interval '6 hours', 'status', 'open'));
  sale := sale || jsonb_build_object('shiftId', historical, 'createdAt', cutoff - interval '1 hour');
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale ||
    jsonb_build_object('id', preserved, 'paidAt', cutoff + interval '1 second', '_backupRestore', true));
  -- Materialize the original audit and balance as they existed before scheduled cutoffs were enforced.
  insert into public.order_events(order_id, type, payload, staff_id)
    select id, 'reopened', jsonb_build_object('amount', total_amount, 'method', payment_method, 'paid_at', paid_at), st.id
    from public.orders where id = preserved;
  update public.orders set status = 'open', reopened_at = cutoff + interval '1.5 seconds', reopen_paid_amount = total_amount,
    reopen_paid_method = payment_method, payment_status = 'unpaid', payment_method = null, paid_at = null where id = preserved;
  perform public._roll_operational_shift(st, cutoff + interval '2 seconds');
  snapshot := public.report_shift(till, historical);
  if not exists (select 1 from public.shifts where id = historical
      and closed_at = cutoff + interval '1.000001 seconds' and z_snapshot = snapshot
      and z_snapshot->>'retained_cash' = '30000') then raise exception 'Scheduled close excluded retained historical cash'; end if;
  outcome := public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert',
    sale || jsonb_build_object('id', gen_random_uuid(), 'paidAt', cutoff + interval '1 second'));
  if outcome->'result'->>'ignored' is distinct from 'payment_shift_closed' then
    raise exception 'Historical adjustment admitted a new post-cutoff payment: %', outcome;
  end if;
  -- No shift was registered when these offline receipts were first received.
  cutoff := '2025-02-10T23:00:00+05:00';
  update public.operational_shift_config set active_from = public._business_date(cutoff);
  sale := sale - 'shiftId';
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale || jsonb_build_object(
    'id', gen_random_uuid(), 'createdAt', cutoff - interval '6 hours 1 minute', 'paidAt', cutoff - interval '5 hours 59 minutes'));
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale || jsonb_build_object(
    'id', gen_random_uuid(), 'createdAt', cutoff - interval '1 minute', 'paidAt', cutoff));
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'order.upsert', sale || jsonb_build_object(
    'id', gen_random_uuid(), 'createdAt', cutoff + interval '23 hours 59 minutes', 'paidAt', cutoff + interval '1 day'));
  perform public._roll_operational_shift(st, cutoff + interval '25 hours');
  select id, z_snapshot into drawer, snapshot from public.shifts where auto_window = public._business_date(cutoff);
  if drawer is null or snapshot is distinct from public.report_shift(till, drawer)
     or snapshot->>'orders_count' is distinct from '1' or snapshot->>'cash_revenue' is distinct from '30000'
     or exists (select 1 from public.shifts where auto_window = public._business_date(cutoff) + 1) then
    raise exception 'Recovered shift did not use the actual tender time: %', snapshot;
  end if;
end $$;
rollback;
