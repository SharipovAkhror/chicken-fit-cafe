begin;
truncate table public.shifts cascade;
do $$
declare
  sender text := public.pos_login('12345678', 'delivery-phone')->>'token';
  till text := public.pos_login('1234', 'delivery-main-till')->>'token';
  other_till text := public.pos_login('12345678', 'delivery-second-till')->>'token';
  kitchen text := public.pos_login('0000', 'delivery-kitchen')->>'token';
  test_staff text := public.pos_login('97531864', 'delivery-test')->>'token';
  shift_id uuid := gen_random_uuid();
  delivery_id uuid := gen_random_uuid();
  cancelled_id uuid := gen_random_uuid();
  test_id uuid := gen_random_uuid();
  send_id uuid := gen_random_uuid();
  invalid_id uuid := gen_random_uuid();
  payment_failure_id uuid := gen_random_uuid();
  t timestamptz := '2025-02-11 17:00+05';
  reconnect_at timestamptz := now() + interval '1 day';
  draft jsonb;
  send_payload jsonb;
  sent jsonb;
  invalid_patch jsonb;
  feed jsonb;
  ticket jsonb;
  ack jsonb;
  original_version integer;
  paid_version integer;
begin
  if sender is null or till is null or other_till is null or kitchen is null or test_staff is null then
    raise exception 'Delivery test requires five authenticated fixture sessions';
  end if;
  if has_table_privilege('anon', 'public.delivery_handoffs', 'SELECT')
     or has_table_privilege('authenticated', 'public.delivery_handoffs', 'INSERT')
     or has_function_privilege('anon', 'public.pos_pull_before_delivery(text,timestamptz)', 'EXECUTE')
     or has_function_privilege('authenticated', 'public.pos_apply_mutation_before_delivery(text,uuid,text,jsonb)', 'EXECUTE')
     or not (select relrowsecurity from pg_class where oid = 'public.delivery_handoffs'::regclass) then
    raise exception 'Delivery scope can be bypassed';
  end if;
  perform public.pos_apply_mutation(till, gen_random_uuid(), 'shift.upsert', jsonb_build_object(
    'id', shift_id, 'initialCash', 10000, 'status', 'open', 'openedAt', t));
  draft := jsonb_build_object(
    'id', delivery_id, 'shiftId', shift_id, 'number', '241', 'type', 'delivery', 'createdAt', t + interval '1 minute',
    'status', 'open', 'paymentStatus', 'unpaid',
    'items', jsonb_build_array(jsonb_build_object('id', 'tea', 'name', 'Tea', 'qty', 1, 'price', 30000)),
    'subtotal', 30000, 'total', 30000);
  perform public.pos_apply_mutation(sender, gen_random_uuid(), 'order.upsert', draft);
  if public.pos_pull(till, null)->'delivery_handoffs' is distinct from '[]'::jsonb then
    raise exception 'An automatically saved draft triggered dispatch';
  end if;

  send_payload := draft || '{"customerPhone":"+998 (90) 123-45-67","deliveryAddress":"Тестовый адрес","deliveryHandoff":true}'::jsonb;
  foreach invalid_patch in array array[
    '{"items":[]}'::jsonb, '{"deliveryAddress":"  \t "}'::jsonb,
    '{"customerPhone":"123-45"}'::jsonb, '{"customerPhone":"1234567890123456"}'::jsonb,
    '{"type":"takeaway"}'::jsonb
  ] loop
    begin
      perform public.pos_apply_mutation(sender, invalid_id, 'order.upsert',
        send_payload || invalid_patch || jsonb_build_object('id', invalid_id));
      raise exception 'Invalid delivery was accepted';
    exception when sqlstate '22023' then
      if sqlerrm is distinct from 'invalid_delivery_handoff' then raise; end if;
    end;
    if exists (select 1 from public.orders where id = invalid_id)
       or exists (select 1 from public.applied_mutations where mutation_id = invalid_id)
       or exists (select 1 from public.delivery_handoffs where id = invalid_id) then
      raise exception 'Invalid dispatch left a partial result';
    end if;
  end loop;

  sent := public.pos_apply_mutation(sender, send_id, 'order.upsert', send_payload);
  if sent->'result' ?| array['ignored', 'skipped'] or
     public.pos_apply_mutation(sender, send_id, 'order.upsert', send_payload || '{"number":"999"}'::jsonb)
       is distinct from jsonb_build_object('duplicate', true, 'result', sent->'result') then
    raise exception 'Dispatch did not keep the original order after retry';
  end if;
  feed := public.pos_pull(till, reconnect_at);
  ticket := feed->'delivery_handoffs'->0;
  original_version := (ticket->>'order_version')::integer;
  if jsonb_array_length(feed->'delivery_handoffs') <> 1 or ticket->>'order_id' is distinct from delivery_id::text
     or ticket->>'number' is distinct from '241' or ticket->>'total' is distinct from '30000'
     or ticket->>'sent_from_here' is distinct from 'false' or ticket->>'cancelled' is distinct from 'false'
     or ticket->>'sent_at' is null or ticket->>'accepted_at' is not null
     or feed->'orders'->0->>'id' is distinct from delivery_id::text
     or public.pos_pull(sender, reconnect_at)->'delivery_handoffs'->0->>'sent_from_here' is distinct from 'true'
     or public.pos_pull(kitchen, reconnect_at)->'delivery_handoffs' is distinct from '[]'::jsonb
     or public.pos_pull(test_staff, reconnect_at)->'delivery_handoffs' is distinct from '[]'::jsonb then
    raise exception 'Dispatch recovery, feed fields or source scoping failed: %', ticket;
  end if;

  if public.pos_delivery_accept(sender, delivery_id, original_version)->>'error' is distinct from 'same_device'
     or public.pos_delivery_accept(kitchen, delivery_id, original_version)->>'error' is distinct from 'not_found'
     or public.pos_delivery_accept(test_staff, delivery_id, original_version)->>'error' is distinct from 'not_found' then
    raise exception 'Unauthorized device or staff role could receive a delivery';
  end if;

  perform public.pos_apply_mutation(sender, gen_random_uuid(), 'order.upsert', (send_payload - 'deliveryHandoff') ||
    jsonb_build_object('status', 'completed', 'paymentStatus', 'paid', 'paymentMethod', 'click_payme', 'paidAt', t + interval '2 minutes'));
  feed := public.pos_pull(till, null);
  ticket := feed->'delivery_handoffs'->0;
  paid_version := (ticket->>'order_version')::integer;
  if ticket->>'accepted_at' is not null or ticket->>'order_id' is distinct from delivery_id::text
     or feed->'orders'->0->>'payment_status' is distinct from 'paid'
     or paid_version is null or paid_version <= original_version
     or public.pos_delivery_accept(till, delivery_id, original_version)->>'error' is distinct from 'changed' then
    raise exception 'Prepayment removed the pending delivery or stale acceptance succeeded';
  end if;
  ack := public.pos_delivery_accept(till, delivery_id, paid_version);
  if ack->>'accepted_at' is null or ack->>'accepted_by' is null
     or public.pos_delivery_accept(other_till, delivery_id, original_version) is distinct from ack
     or not exists (select 1 from public.delivery_handoffs where id = delivery_id and accepted_device_id = 'delivery-main-till')
     or public.pos_pull(till, reconnect_at)->'delivery_handoffs' is distinct from '[]'::jsonb
     or public.pos_pull(sender, reconnect_at)->'delivery_handoffs'->0->>'accepted_at' is distinct from ack->>'accepted_at' then
    raise exception 'First acceptance was not durable or could be overwritten';
  end if;

  perform public.pos_apply_mutation(sender, gen_random_uuid(), 'order.upsert', send_payload || jsonb_build_object('id', cancelled_id));
  select version into original_version from public.orders where id = cancelled_id;
  perform public.pos_apply_mutation(sender, gen_random_uuid(), 'order.cancel', jsonb_build_object('id', cancelled_id, 'reason', 'Test'));
  if public.pos_delivery_accept(till, cancelled_id, original_version)->>'error' is distinct from 'cancelled'
     or public.pos_pull(till, reconnect_at)->'delivery_handoffs' is distinct from '[]'::jsonb
     or not exists (select 1 from jsonb_array_elements(public.pos_pull(sender, reconnect_at)->'delivery_handoffs') row
                    where row->>'order_id' = cancelled_id::text and row->>'cancelled' = 'true') then
    raise exception 'Cancellation raced with the handoff';
  end if;

  perform public.pos_apply_mutation(test_staff, gen_random_uuid(), 'order.upsert',
    (send_payload - 'shiftId') || jsonb_build_object('id', test_id));
  if public.pos_pull(till, reconnect_at)->'delivery_handoffs' is distinct from '[]'::jsonb
     or public.pos_delivery_accept(till, test_id, original_version)->>'error' is distinct from 'not_found'
     or public.pos_pull(test_staff, reconnect_at)->'delivery_handoffs'->0->>'order_id' is distinct from test_id::text then
    raise exception 'A test dispatch escaped its scope';
  end if;

  sent := public.pos_apply_mutation(sender, gen_random_uuid(), 'order.upsert', send_payload || jsonb_build_object(
    'id', payment_failure_id, 'paymentStatus', 'paid', 'paymentMethod', 'cash',
    'paidAt', t + interval '7 hours', 'status', 'completed'));
  if sent->'result'->>'ignored' is distinct from 'payment_shift_closed'
     or exists (select 1 from public.delivery_handoffs where id = payment_failure_id) then
    raise exception 'The rejected payment created a delivery handoff';
  end if;
end $$;
rollback;
