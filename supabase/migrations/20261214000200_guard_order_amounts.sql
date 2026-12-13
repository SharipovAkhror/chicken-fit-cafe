-- Match domain/cart.ts. Guard new amounts without rewriting historical receipts.
create or replace function public._guard_order_amounts()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if row(new.subtotal, new.total_amount, new.delivery_fee, new.cash_received, new.change_amount)
       is not distinct from row(old.subtotal, old.total_amount, old.delivery_fee, old.cash_received, old.change_amount) then
      return new;
    end if;
  end if;

  if greatest(new.subtotal, new.total_amount, new.delivery_fee, new.cash_received, new.change_amount) > 50000000 then
    raise exception 'Сумма заказа или наличных превышает лимит 50 000 000 сум. Проверьте ввод.'
      using errcode = '23514';
  end if;
  return new;
end
$$;
revoke execute on function public._guard_order_amounts() from public, anon, authenticated;

create or replace trigger orders_amount_limit
before insert or update of subtotal, total_amount, delivery_fee, cash_received, change_amount on public.orders
for each row execute function public._guard_order_amounts();
