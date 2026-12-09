begin;
do $$
declare
  admin text := public.pos_login('12345678','service-report-test-admin')->>'token';
  cashier text := public.pos_login('1234','service-report-test-cashier')->>'token';
  result jsonb;
  sale uuid := gen_random_uuid();
  menu_id text := 'service-report-test-portion';
begin
  if admin is null or cashier is null then raise exception 'Missing test sessions'; end if;
  perform public.pos_apply_mutation(admin, gen_random_uuid(), 'order.upsert', jsonb_build_object(
    'id', sale, 'number', '021', 'type', 'takeaway', 'status', 'completed',
    'createdAt', '2026-11-11T23:58:00+05:00', 'paidAt', '2026-11-12T00:05:00+05:00',
    'paymentStatus', 'paid', 'paymentMethod', 'cash', 'total', 70000, 'subtotal', 70000,
    'items', jsonb_build_array(
      jsonb_build_object('id','chicken-1kg','name','Курица 750 г','price',30000,'originalPrice',30000,'qty',1,
        'weightKg',0.750,'weightEntry','preset','weightEdited',true),
      jsonb_build_object('id','chicken-1kg','name','Курица 750 г','price',20000,'originalPrice',25000,'qty',1,
        'weightKg',0.750,'weightEntry','amount'),
      jsonb_build_object('id','chicken-1kg','name','Курица 500 г','price',20000,'originalPrice',20000,'qty',1,'weightKg',0.500)
    )));

  insert into public.menu_item_history(menu_item_id, source, changed_at, old_values, new_values) values
    (menu_id, 'pos', '2026-11-12T17:00:00+05:00', null, '{"id":"x"}'),
    (menu_id, 'pos', '2026-11-12T17:01:00+05:00', '{"is_deleted":false}', '{"isDeleted":true}'),
    (menu_id, 'pos', '2026-11-12T17:02:00+05:00', '{"is_deleted":true}', '{"isDeleted":false}'),
    (menu_id, 'pos', '2026-11-12T17:03:00+05:00', '{"price":20000}', '{"price":25000}'),
    (menu_id, 'legacy_rescue', '2026-11-12T17:04:00+05:00', null, '{"id":"legacy"}');

  result := public.report_service_patterns(admin,'2026-11-12','2026-11-12');
  if (result->>'paid_orders')::int is distinct from 1 or (result->>'changed_prices')::int is distinct from 1
    or result->'weight' is distinct from '{"lines":3,"preset":1,"manual":0,"amount":1,"edited":1,"unknown":1}'::jsonb
    or result->'catalog' is distinct from '{"created":1,"archived":1,"restored":1,"edited":1}'::jsonb
    or result->'popular_weights'->0->>'grams' is distinct from '750'
    or result->'popular_weights'->0->>'orders' is distinct from '1'
    or result->'popular_weights'->0->>'lines' is distinct from '2' then
    raise exception 'Unexpected service report: %', result;
  end if;
  result := public.report_service_patterns(admin,'2026-11-11','2026-11-11');
  if result->>'paid_orders' is distinct from '0' then raise exception 'Report used creation date instead of payment date'; end if;
  begin
    perform public.report_service_patterns(cashier,'2026-11-12','2026-11-12');
    raise exception 'Cashier accessed manager report';
  exception when insufficient_privilege then null;
  end;
end $$;
rollback;
