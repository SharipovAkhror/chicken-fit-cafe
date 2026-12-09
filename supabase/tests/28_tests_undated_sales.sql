\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('undated-sales-fixture'), id, 'undated-sales-fixture', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

insert into public.orders(id, order_number, order_type, total_amount, payment_method,
  payment_status, status, source, created_at, paid_at, business_date, data_quality)
values
  ('28000000-0000-4000-8000-000000000001', '28-old', 'takeaway', 15000, 'cash',
    'paid', 'completed', 'legacy_rescue', '2026-02-04 20:00+05', '2026-02-04 20:00+05', '2026-02-04',
    array['payment_date_inferred', 'created_at_unknown']),
  ('28000000-0000-4000-8000-000000000003', '28-known', 'takeaway', 120000, 'click_payme',
    'paid', 'completed', 'legacy_rescue', '2026-02-04 23:56+05', '2026-02-05 00:01+05', '2026-02-04',
    array['created_at_unknown', 'payment_timezone_inferred']),
  ('28000000-0000-4000-8000-000000000004', '28-created', 'takeaway', 90000, 'cash',
    'paid', 'completed', 'legacy_rescue', '2026-02-04 15:00+05', '2026-02-04 15:00+05', '2026-02-04',
    array['payment_date_inferred']);

insert into public.orders(id, order_number, order_type, total_amount, payment_method,
  payment_status, status, source, created_at, reopened_at, paid_at, business_date, data_quality)
values ('28000000-0000-4000-8000-000000000005', '28-repaid', 'takeaway', 45000, 'cash',
  'paid', 'completed', 'legacy_rescue', '2026-02-04 15:00+05', '2026-02-06 12:00+05', '2026-02-06 12:05+05',
  '2026-02-04', array['payment_date_unknown', 'created_at_unknown']);

set local role anon;
select public.pos_apply_mutation('undated-sales-fixture', gen_random_uuid(), 'legacy.order',
  '{"id":"28000000-0000-4000-8000-000000000002","legacyId":"undated-fixture","type":"takeaway",
    "status":"completed","paymentStatus":"paid","paymentMethod":"cash","total":20000,
    "createdAt":"2026-02-05T20:00:00+05:00","paidAt":null,
    "dataQuality":["payment_date_unknown","created_at_unknown"],"items":[]}'::jsonb);

do $$
declare
  tok text := 'undated-sales-fixture';
  r jsonb := public.report_sales(tok, '2026-02-04', '2026-02-05');
begin
  if (r->'totals'->>'revenue')::int is distinct from 210000
     or (r->'totals'->>'orders')::int is distinct from 2
     or (r->'by_day'->0->>'revenue')::int is distinct from 90000
     or (r->'by_day'->1->>'revenue')::int is distinct from 120000 then
    raise exception 'FAIL: receipts without source dates were included in daily sales';
  end if;
  if (r->'quality'->>'undated_legacy_orders')::int is distinct from 2
     or (r->'quality'->>'undated_legacy_amount')::int is distinct from 35000 then
    raise exception 'FAIL: undated receipts are missing from reconciliation';
  end if;
  r := public.report_sales(tok, '2026-02-06', '2026-02-06');
  if (r->'quality'->>'undated_legacy_amount')::int is distinct from 35000
     or (r->'totals'->>'revenue')::int is distinct from 45000 then
    raise exception 'FAIL: undated receipts or a later genuine repayment were attributed incorrectly';
  end if;
  raise notice 'OK: paid receipt dates, known creation-date fallback and 35000 undated shown separately';
end $$;
reset role;
do $$ begin
  if (select paid_at from public.orders where legacy_id = 'undated-fixture')
     is distinct from '2026-02-05 20:00+05'::timestamptz then
    raise exception 'FAIL: legacy receipt no longer satisfies the existing paid_at constraint';
  end if;
end $$;
rollback;
