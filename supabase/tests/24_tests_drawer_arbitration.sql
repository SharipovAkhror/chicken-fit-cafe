begin;
truncate table public.shifts cascade;
do $$
declare
  a text := public.pos_login('1234','till-a')->>'token';
  b text := public.pos_login('1234','till-b')->>'token';
  dev text := public.pos_login('97531864','test-till')->>'token';
  kitchen text := public.pos_login('0000','kitchen-till')->>'token';
  t timestamptz := '2025-02-11 17:00+05';
  winner uuid := gen_random_uuid();
  loser uuid := gen_random_uuid();
  successor uuid := gen_random_uuid();
  receipt uuid := gen_random_uuid();
  disputed uuid := gen_random_uuid();
  open_id uuid := gen_random_uuid();
  close_id uuid := gen_random_uuid();
  pay_id uuid := gen_random_uuid();
  open_b jsonb;
  close_b jsonb;
  sale jsonb;
  conflict jsonb;
  result jsonb;
  feed jsonb;
begin
  perform public.pos_apply_mutation(a, gen_random_uuid(), 'shift.upsert', jsonb_build_object(
    'id', winner, 'openedAt', t, 'deviceId', 'a', 'initialCash', 18000, 'status', 'open'));
  open_b := jsonb_build_object('id', loser, 'openedAt', t - interval '5 minutes', 'deviceId', 'b',
    'initialCash', 12000, 'status', 'open');
  conflict := public.pos_apply_mutation(b, open_id, 'shift.upsert', open_b)->'result';
  if conflict is distinct from jsonb_build_object('id', loser, 'canonical_shift_id', winner,
      'ignored', 'shift_open_conflict', 'requested_opened_at', t - interval '5 minutes', 'initial_cash', 12000, 'device_id', 'b')
      or exists (select 1 from public.shifts where id = loser) then
    raise exception 'Missing original offline opening evidence: %', conflict;
  end if;
  if public.pos_apply_mutation(b, open_id, 'shift.upsert', open_b || '{"initialCash":999}') is distinct from
      jsonb_build_object('duplicate', true, 'result', conflict) then raise exception 'Lost ACK changed opening evidence'; end if;
  sale := jsonb_build_object('id', receipt, 'shiftId', loser, 'number', '241', 'type', 'takeaway',
    'createdAt', t + interval '1 minute', 'status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'cash',
    'paidAt', t + interval '2 minutes', 'items', jsonb_build_array(jsonb_build_object('id','tea','name','Tea','qty',1,'price',30000)),
    'subtotal',30000,'total',30000);
  result := public.pos_apply_mutation(b, pay_id, 'order.upsert', sale)->'result';
  if result->>'requested_shift_id' is distinct from loser::text or public.pos_apply_mutation(b, pay_id, 'order.upsert', sale) is distinct from
      jsonb_build_object('duplicate',true,'result',result) then raise exception 'Receipt replay lost original drawer: %', result; end if;
  if not exists (select 1 from public.orders where id = receipt and shift_id = winner and paid_at = t + interval '2 minutes')
      or public.report_shift(a,winner)->>'expected_cash' is distinct from '48000' then
    raise exception 'Alias sale or opening float counted incorrectly';
  end if;
  result := public.pos_apply_mutation(b, gen_random_uuid(), 'order.upsert', sale ||
    jsonb_build_object('id', disputed, 'paidAt', t - interval '1 minute'))->'result';
  if result->>'ignored' is distinct from 'payment_shift_closed' or result->>'requested_shift_id' is distinct from loser::text
      or result->>'amount' is distinct from '30000' or exists(select 1 from public.orders where id = disputed) then
    raise exception 'Pre-open tender incorrectly attributed: %', result;
  end if;
  close_b := jsonb_build_object('id',loser,'status','closed','closedAt',t + interval '1 hour','countedCash',42000,'notes','office');
  result := public.pos_apply_mutation(b,close_id,'shift.upsert',close_b)->'result';
  if result->>'ignored' is distinct from 'shift_alias_close' or result->>'canonical_shift_id' is distinct from winner::text
      or result->>'counted_cash' is distinct from '42000' or result->>'notes' is distinct from 'office'
      or (result->>'requested_closed_at')::timestamptz is distinct from t + interval '1 hour'
      or public.pos_apply_mutation(b,close_id,'shift.upsert',close_b) is distinct from jsonb_build_object('duplicate',true,'result',result)
      or not exists(select 1 from public.shifts where id = winner and status = 'open' and counted_cash is null) then
    raise exception 'Close evidence or canonical drawer changed: %',result;
  end if;
  -- Recovery works even with a prior-version cursor already beyond the conflict ACK.
  feed := jsonb_build_array(jsonb_build_object('id',loser,'canonical_shift_id',winner,'has_close_attempt',true));
  if public.pos_pull(b,null)->'shift_aliases' is distinct from feed or public.pos_pull(b,now() + interval '1 day')->'shift_aliases' is distinct from feed
      or public.pos_pull(kitchen,null)->'shift_aliases' is distinct from '[]'::jsonb
      or public.pos_pull(dev,null)->'shift_aliases' is distinct from '[]'::jsonb then raise exception 'Alias recovery or scope failed'; end if;
  result := public.pos_apply_mutation(dev,gen_random_uuid(),'shift.upsert',open_b || jsonb_build_object('id',gen_random_uuid()))->'result';
  if result ? 'ignored' then raise exception 'Independent test scope lost its drawer: %',result; end if;
  result := public.pos_apply_mutation(a,gen_random_uuid(),'legacy.shift',open_b || jsonb_build_object('id',gen_random_uuid()))->'result';
  if result ? 'ignored' then raise exception 'Legacy import was arbitrated'; end if;
  result := public.pos_apply_mutation(a,gen_random_uuid(),'shift.upsert',open_b ||
    jsonb_build_object('id',gen_random_uuid(),'_backupRestore',true,'status','closed','closedAt',t))->'result';
  if result ? 'ignored' then raise exception 'Backup import was arbitrated'; end if;
  perform public.pos_apply_mutation(a,gen_random_uuid(),'shift.upsert',jsonb_build_object('id',winner,'status','closed','closedAt',t+interval '2 hours','countedCash',48000));
  perform public.pos_apply_mutation(a,gen_random_uuid(),'shift.upsert',jsonb_build_object('id',successor,'openedAt',t+interval '2 hours','initialCash',20000));
  perform public.pos_apply_mutation(b,gen_random_uuid(),'order.upsert',sale || jsonb_build_object('id',disputed,'paidAt',t+interval '3 hours'));
  if not exists(select 1 from public.orders where id=disputed and shift_id=successor)
      or public.report_shift(a,successor)->>'expected_cash' is distinct from '50000' then raise exception 'Later checkout failed'; end if;
  result := public.pos_apply_mutation(b,gen_random_uuid(),'shift.upsert',open_b || jsonb_build_object('id',gen_random_uuid(),'openedAt',t+interval '6 hours'))->'result';
  if result ? 'ignored' then raise exception 'After-hours open exactly at 23:00 was blocked'; end if;
end $$;
rollback;
