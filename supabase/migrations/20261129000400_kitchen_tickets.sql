alter table public.orders add column if not exists kitchen_sent_at timestamptz;

-- Preserve preexisting paid sent rows as completed for the kitchen.
create or replace function public._stamp_kitchen_ticket()
returns trigger language plpgsql set search_path = '' as $$
begin
  if new.status = 'open' then new.kitchen_sent_at := null; end if;
  if new.source = 'legacy_rescue' or new.status <> 'sent' then return new; end if;
  if tg_op = 'INSERT' then
    new.kitchen_sent_at := clock_timestamp();
  elsif old.status <> 'sent' or old.payment_status = 'unpaid' then
    new.kitchen_sent_at := coalesce(new.kitchen_sent_at, clock_timestamp());
  end if;
  return new;
end $$;
revoke all on function public._stamp_kitchen_ticket() from public, anon, authenticated;
drop trigger if exists stamp_kitchen_ticket on public.orders;
create trigger stamp_kitchen_ticket before insert or update of status, payment_status on public.orders
for each row execute function public._stamp_kitchen_ticket();
