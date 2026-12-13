\set ON_ERROR_STOP 1
begin;

insert into public.staff_sessions(token_hash, staff_id, device_id, expires_at)
select public._hash_token('order-amount-test'), id, 'order-amount-test', now() + interval '1 hour'
from public.staff where role = 'cashier' and is_active and not is_test limit 1;

do $$
declare
  v_order_id uuid := gen_random_uuid();
  v_mutation_id uuid := gen_random_uuid();
  draft jsonb := jsonb_build_object('id', v_order_id, 'type', 'takeaway', 'status', 'open',
    'paymentStatus', 'unpaid', 'items', '[{"id":"tea","name":"Чай","qty":1,"price":5000}]'::jsonb);
begin
  if (select count(*) from public.menu_items
      where category_id = 'coffee' and image_url = '/menu/' || id || '.webp') <> 8 then
    raise exception 'Expected eight seeded coffee photos';
  end if;

  begin
    perform public.pos_apply_mutation('order-amount-test', v_mutation_id, 'order.upsert',
      draft || '{"subtotal":1000000000,"total":1000000000}');
    raise exception 'An order for one billion passed the server';
  exception when check_violation then
    if sqlerrm not like 'Сумма заказа или наличных превышает лимит%' then raise; end if;
  end;
  if exists (select from public.orders o where o.id = v_order_id)
     or exists (select from public.applied_mutations m where m.mutation_id = v_mutation_id) then
    raise exception 'The rejected save left an order or marked the mutation as applied';
  end if;

  perform public.pos_apply_mutation('order-amount-test', v_mutation_id, 'order.upsert',
    draft || '{"subtotal":5000,"total":5000}');
  if not exists (select from public.orders o where o.id = v_order_id and o.total_amount = 5000) then
    raise exception 'Could not save the order after correcting the amount';
  end if;

  begin
    update public.orders o set cash_received = 1000000000 where o.id = v_order_id;
    raise exception 'An excessive cash tender passed the server';
  exception when check_violation then
    if sqlerrm not like 'Сумма заказа или наличных превышает лимит%' then raise; end if;
  end;
end
$$;
rollback;
