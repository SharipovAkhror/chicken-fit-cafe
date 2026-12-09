begin;
-- The fixed schedule below must not overlap a drawer left by another test.
truncate table public.shifts cascade;
do $$
declare
  cashier public.staff;
  cashier_token text;
  kitchen_token text;
  sid uuid;
  debt uuid := gen_random_uuid();
  entry uuid := gen_random_uuid();
  ticket uuid := gen_random_uuid();
  result jsonb;
  sale jsonb;
begin
  select * into cashier from public.staff where name = 'Кассир 1';
  cashier_token := public.pos_login('1234','operations-cashier')->>'token';
  kitchen_token := public.pos_login('0000','operations-kitchen')->>'token';
  if cashier_token is null or kitchen_token is null then raise exception 'Expected test sessions'; end if;
  update public.operational_shift_config set active_from = '2026-12-01';
  perform public._roll_operational_shift(cashier, '2026-12-02T16:59:00+05:00');
  if exists (select 1 from public.shifts where auto_window = '2026-12-02') then raise exception 'Opened before 17:00'; end if;
  perform public._roll_operational_shift(cashier, '2026-12-02T17:00:00+05:00');
  select id into sid from public.shifts where auto_window = '2026-12-02' and status = 'open';
  if sid is null then raise exception 'Missed operational opening'; end if;
  perform public._roll_operational_shift(cashier, '2026-12-02T17:01:00+05:00');
  if (select count(*) from public.shifts where auto_window = '2026-12-02') <> 1 then raise exception 'Duplicate operational shift'; end if;
  result := public.pos_reconcile_shift(cashier_token, sid, 20000, null, null);
  if result->>'opening_cash_confirmed_at' is null then raise exception 'Missing opening cash confirmation'; end if;

  sale := jsonb_build_object('id', ticket, 'number','201', 'type','takeaway',
    'createdAt','2026-12-02T18:00:00+05:00', 'shiftId',sid, 'status','sent', 'paymentStatus','unpaid',
    'items',jsonb_build_array(jsonb_build_object('id','strips-5','name','Стрипсы','qty',1,'price',10000,'isKitchen',true)),
    'subtotal',10000,'discountAmount',0,'discountPercent',0,'deliveryFee',0,'total',10000);
  perform public.pos_apply_mutation(cashier_token, gen_random_uuid(), 'order.upsert', sale);
  perform public.pos_apply_mutation(cashier_token, gen_random_uuid(), 'order.upsert', sale ||
    jsonb_build_object('paymentStatus','paid','paymentMethod','cash','paidAt','2026-12-02T18:30:00+05:00'));
  if not exists (select 1 from public.orders where id = ticket and status='sent' and kitchen_sent_at is not null and payment_status='paid') then
    raise exception 'Paid ticket left the kitchen';
  end if;
  perform public.pos_apply_mutation(kitchen_token, gen_random_uuid(), 'order.set_status', jsonb_build_object('id',ticket,'status','cooking'));
  if (select status from public.orders where id=ticket) <> 'cooking' then raise exception 'Kitchen transition missing'; end if;

  perform public._roll_operational_shift(cashier, '2026-12-03T07:00:00+05:00');
  if not exists (select 1 from public.shifts where id=sid and status='closed'
      and closed_at='2026-12-02T23:00:00+05:00' and counted_cash is null) then raise exception 'Missed automatic closing'; end if;
  result := public.pos_reconcile_shift(cashier_token, sid, null, 31000, 'Пересчитано');
  if (result->'z_snapshot'->>'counted_cash')::integer is distinct from 31000
     or (result->'z_snapshot'->>'expected_cash')::integer is distinct from 30000 then raise exception 'Invalid final shift snapshot: %', result; end if;

  sale := sale || jsonb_build_object('id',gen_random_uuid(),'shiftId',null,'createdAt','2026-12-03T18:00:00+05:00',
    'status','completed','paymentStatus','paid','paymentMethod','cash','paidAt','2026-12-03T18:30:00+05:00');
  perform public.pos_apply_mutation(cashier_token,gen_random_uuid(),'order.upsert',sale);
  perform public._roll_operational_shift(cashier, '2026-12-04T07:00:00+05:00');
  if not exists (select 1 from public.shifts where auto_window='2026-12-03' and status='closed' and counted_cash is null
      and (z_snapshot->>'cash_revenue')::integer=10000) then raise exception 'Offline day missing from shift totals'; end if;
  select id into sid from public.shifts where auto_window='2026-12-03';
  perform public.pos_apply_mutation(cashier_token, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id',sid,'status','closed','countedCash',11000,'closedAt','2026-12-04T07:00:00+05:00'));
  if not exists (select 1 from public.shifts where id=sid and closed_at='2026-12-03T23:00:00+05:00'
      and counted_cash=11000 and (z_snapshot->>'counted_cash')::integer=11000) then
    raise exception 'Late physical count changed the effective closing time or was lost';
  end if;

  perform public.pos_debt_apply(cashier_token,entry,debt,'charge',45000,'Тестовый гость',null);
  result := public.pos_debt_apply(cashier_token,entry,debt,'charge',45000,'Тестовый гость',null);
  if result->>'duplicate' is distinct from 'true' then raise exception 'A repeated request was applied twice'; end if;
  perform public.pos_debt_apply(cashier_token,gen_random_uuid(),debt,'payment',5000,null,null);
  if (select balance from public.customer_debts where id=debt) is distinct from 40000 then raise exception 'Invalid partial payment'; end if;
  begin
    perform public.pos_debt_apply(cashier_token,gen_random_uuid(),debt,'payment',41000,null,null);
    raise exception 'Overpayment allowed';
  exception when invalid_parameter_value then null;
  end;
  entry := gen_random_uuid();
  begin
    perform public.pos_debt_apply(cashier_token,entry,debt,'close',45000,null,null);
    raise exception 'Close with stale amount allowed';
  exception when invalid_parameter_value then null;
  end;
  perform public.pos_debt_apply(cashier_token,entry,debt,'close',40000,null,null);
  perform public.pos_debt_apply(cashier_token,entry,debt,'close',40000,null,null);
  if (select balance from public.customer_debts where id=debt) is distinct from 0
    or jsonb_array_length(public.pos_debt_history(cashier_token,debt)) <> 3 then raise exception 'Invalid debt ledger'; end if;
  begin
    perform public.pos_debts(kitchen_token);
    raise exception 'Kitchen role should not read debt ledger';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;
