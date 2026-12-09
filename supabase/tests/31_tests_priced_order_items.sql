\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('priced-order-fixture'), id, 'priced-order-fixture', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

do $$
declare
  tok text := 'priced-order-fixture';
  v_existing uuid := gen_random_uuid();
  v_offline uuid := gen_random_uuid();
  v_rejected uuid := gen_random_uuid();
  v_mutation uuid := gen_random_uuid();
  v_line jsonb := '{"id":"coffee-latte","name":"Латте","qty":1,"price":19000,"originalPrice":19000,"isKitchen":false}';
  v_original jsonb;
  v_draft jsonb := '{"type":"takeaway","status":"open","paymentStatus":"unpaid","subtotal":19000,"total":19000}';
  v_legacy jsonb := v_draft || jsonb_build_object('id', v_existing, 'items', jsonb_build_array(v_line));
  v_result jsonb;
begin
  begin
    perform public.pos_apply_mutation(tok, v_mutation, 'order.upsert',
      v_draft || jsonb_build_object('id', v_rejected, 'items', jsonb_build_array(v_line)));
    raise exception 'FAIL: new unsized drinks passed the server';
  exception when invalid_parameter_value then
    if sqlerrm not like 'Выберите размер напитка.%' then raise; end if;
  end;
  if exists (select from public.orders where id = v_rejected)
      or exists (select from public.applied_mutations where mutation_id = v_mutation) then
    raise exception 'FAIL: rejected mutation left order data or deduplication marker';
  end if;

  perform public.pos_apply_mutation(tok, gen_random_uuid(), 'order.upsert', v_legacy || '{"_backupRestore":true}');
  v_original := (select items from public.orders where id = v_existing);
  perform public.pos_apply_mutation(tok, gen_random_uuid(), 'order.upsert',
    v_legacy || '{"notes":"Старый чек"}');
  if (select items from public.orders where id = v_existing) is distinct from v_original
      or (select notes from public.orders where id = v_existing) is distinct from 'Старый чек' then
    raise exception 'FAIL: existing snapshots could not be saved unchanged';
  end if;
  perform public.pos_apply_mutation(tok, gen_random_uuid(), 'order.upsert', v_legacy || jsonb_build_object(
    'items', v_original || '[{"id":"tea","name":"Чай","qty":1,"price":5000}]', 'subtotal', 24000, 'total', 24000));
  if (select items->0 from public.orders where id = v_existing) is distinct from v_original->0 then
    raise exception 'FAIL: historical snapshot was not retained when an unrelated item was added';
  end if;
  begin
    perform public.pos_apply_mutation(tok, gen_random_uuid(), 'order.upsert', v_legacy || jsonb_build_object(
      'items', jsonb_build_array(v_line || '{"qty":2}'), 'subtotal', 38000, 'total', 38000));
    raise exception 'FAIL: extra unsized quantity passed the server';
  exception when invalid_parameter_value then
    if sqlerrm not like 'Выберите размер напитка.%' then raise; end if;
  end;

  update public.menu_items
    set price = 24000, options = jsonb_set(options, '{pricedVariants}', (options->'pricedVariants') - 1)
    where id = 'coffee-latte';
  -- Device previously saw an L for 21000, the cashier entered an authorized manual price.
  v_line := v_line || '{"name":"Латте (L)","price":20000,"originalPrice":21000,"pricedVariantId":"l"}';
  perform public.pos_apply_mutation(tok, v_mutation, 'order.upsert',
    v_draft || jsonb_build_object('id', v_offline, 'items', jsonb_build_array(v_line), 'subtotal', 20000, 'total', 20000));
  if not exists (select from public.orders where id = v_offline and items = jsonb_build_array(v_line) and total_amount = 20000)
     or not exists (select from public.order_items where order_id = v_offline
       and name_snapshot = 'Латте (L)' and unit_price = 20000 and original_price = 21000) then
    raise exception 'FAIL: offline selection or manual price did not survive unchanged';
  end if;
  v_result := public.pos_apply_mutation(tok, v_mutation, 'order.upsert', v_legacy);
  if v_result->>'duplicate' is distinct from 'true' then raise exception 'FAIL: idempotent response changed'; end if;
  raise notice 'OK: rejects new unsized lines, preserves historical and offline snapshots and manual prices';
end $$;
rollback;
