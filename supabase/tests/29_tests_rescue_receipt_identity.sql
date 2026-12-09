\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('identity-fixture'), id, 'identity-fixture', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

insert into public.orders (id, legacy_id, order_number, order_type, total_amount, payment_status, status,
  source, created_at, paid_at, business_date)
values
  ('29000000-0000-4000-8000-000000000001', 'other-check', 'check-1', 'takeaway', 35000, 'paid',
    'completed', 'legacy_rescue', '2026-02-12 10:00+05', '2026-02-12 10:00+05', '2026-02-12'),
  ('29000000-0000-4000-8000-000000000002', 'old-reference', 'check-2', 'takeaway', 90000, 'paid',
    'completed', 'legacy_rescue', '2026-02-13 10:00+05', '2026-02-13 10:00+05', '2026-02-13');

set local role anon;
do $$
declare
  tok text := 'identity-fixture';
  r jsonb := public.rescue_verify(tok);
begin
  if r->'orders_by_day'->'2026-02-12' is distinct from '{"count":1,"total":35000}'::jsonb then
    raise exception 'FAIL: fixture must satisfy the old day and amount check';
  end if;
  r := public.rescue_verify_receipts(tok, '[
    {"id":"29000000-0000-4000-8000-000000000003","legacy_id":"expected-check","total":35000,"payment_status":"paid"},
    {"id":"29000000-0000-4000-8000-000000000004","legacy_id":"old-reference","total":90000,"payment_status":"paid","paid_day":"2026-02-13"},
    {"id":"29000000-0000-4000-8000-000000000001","legacy_id":"other-check","total":120000,"payment_status":"paid"},
    {"id":"29000000-0000-4000-8000-000000000002","legacy_id":"old-reference","total":90000,"payment_status":"paid","paid_day":"2026-02-14"}
  ]'::jsonb);
  if r is distinct from '{"checked":4,"missing":1,"conflicting":2}'::jsonb then
    raise exception 'FAIL: exact identity reconciliation %', r;
  end if;
  raise notice 'OK: same-day receipts cannot mask a missing identity; known alias and mismatched amounts checked';
end $$;
rollback;
