\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('sales-date-fixture'), id, 'sales-date-fixture', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

set local role anon;
do $$
declare
  tok text := 'sales-date-fixture';
  sid uuid := '09000000-0000-4000-8000-000000010001';
  m uuid := '09000000-0000-4000-8000-000000010002';
  p jsonb;
  r jsonb;
  shift_revenue bigint;
begin
  perform public.pos_apply_mutation(tok, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', sid, 'openedAt', '2026-02-04T22:00:00+05:00', 'initialCash', 10000));
  -- The v2 X report can also include unlinked receipts already present in the fixture.
  shift_revenue := (public.report_shift(tok, sid)->>'total_revenue')::bigint + 210000;

  p := jsonb_build_object(
    'id', '09000000-0000-4000-8000-000000010003', 'number', 'date-1', 'type', 'takeaway',
    'createdAt', '2026-02-04T23:40:00+05:00', 'paidAt', '2026-02-04T23:59:59+05:00',
    'status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'cash', 'shiftId', sid,
    'total', 90000, 'subtotal', 90000, 'items', jsonb_build_array(jsonb_build_object('name', 'Fixture', 'price', 90000, 'qty', 1)));
  perform public.pos_apply_mutation(tok, gen_random_uuid(), 'order.upsert', p);

  p := p || jsonb_build_object(
    'id', '09000000-0000-4000-8000-000000010004', 'number', 'date-2', 'paidAt', '2026-02-04T19:00:01Z',
    'paymentMethod', 'click_payme', 'total', 120000, 'subtotal', 120000,
    'items', jsonb_build_array(jsonb_build_object('name', 'Fixture', 'price', 120000, 'qty', 1)));
  perform public.pos_apply_mutation(tok, m, 'order.upsert', p);
  if (public.pos_apply_mutation(tok, m, 'order.upsert', p)->>'duplicate')::boolean is distinct from true then
    raise exception 'FAIL: lost-response retry applied twice';
  end if;

  r := public.report_sales(tok, date '2026-02-04', date '2026-02-05');
  if r->'by_day' is distinct from
      '[{"day":"2026-02-04","orders":1,"revenue":90000,"cash":90000,"click":null,"legacy_orders":0,"flagged_orders":0},
        {"day":"2026-02-05","orders":1,"revenue":120000,"cash":null,"click":120000,"legacy_orders":0,"flagged_orders":0}]'::jsonb
      or (r->'totals'->>'revenue')::int is distinct from 210000 then
    raise exception 'FAIL: sales grouped by shift day instead of paid day: %', r->'by_day';
  end if;
  if (public.report_sales(tok, date '2026-02-05', date '2026-02-05')->'totals'->>'revenue')::int is distinct from 120000 then
    raise exception 'FAIL: single-day report excludes crossing-midnight payment';
  end if;
  if (public.report_shift(tok, sid)->>'total_revenue')::bigint is distinct from shift_revenue then
    raise exception 'FAIL: X report lost a payment from its shift';
  end if;
  perform public.pos_apply_mutation(tok, gen_random_uuid(), 'shift.upsert',
    jsonb_build_object('id', sid, 'status', 'closed', 'closedAt', '2026-02-05T01:00:00+05:00', 'countedCash', 100000));
  reset role;
  if (select (z_snapshot->>'total_revenue')::bigint from public.shifts where id = sid) is distinct from shift_revenue then
    raise exception 'FAIL: Z snapshot lost a payment from its shift';
  end if;
  raise notice 'OK: 90000 / 120000 by Samarkand day, 210000 by shift, lost-response retry deduplicated';
end $$;
rollback;
