-- Заказ хранит один способ оплаты. Доплата и возврат по возобновлённому заказу идут тем же способом.
create or replace function public._guard_reopen_tender()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.payment_status = 'paid'
     and (old.payment_status <> 'paid' or new.payment_method is distinct from old.payment_method)
     and old.reopened_at is not null and old.reopen_paid_amount > 0 and old.reopen_paid_method is not null
     and new.payment_method is distinct from old.reopen_paid_method then
    raise exception 'reopen_tender_mismatch' using errcode = '22023';
  end if;
  return new;
end $$;
revoke all on function public._guard_reopen_tender() from public, anon, authenticated;
drop trigger if exists guard_reopen_tender on public.orders;
create trigger guard_reopen_tender before update of payment_status, payment_method on public.orders
for each row execute function public._guard_reopen_tender();
