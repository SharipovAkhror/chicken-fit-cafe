\set ON_ERROR_STOP 1
begin;

\ir ../../scripts/demo-sales.sql

create temporary table demo_receipts as
  select o.id, o.order_number, o.business_date, o.total_amount
  from public.orders o
  where o.order_number like 'DEMO-%' and o.business_date between public._business_date(now()) - 2 and public._business_date(now());

do $$
begin
  if (select count(*) from demo_receipts) <> 9
      or (select count(distinct business_date) from demo_receipts) <> 3
      or (select count(*) from public.order_items where order_id in (select id from demo_receipts)) <> 9 then
    raise exception 'Expected 9 receipts and 9 receipt lines across 3 Samarkand dates';
  end if;
end $$;

update public.orders set notes = 'operator change' where id = (select id from demo_receipts order by order_number limit 1);
delete from public.orders where id = (select id from demo_receipts order by order_number desc limit 1);
insert into public.orders (order_number, order_type, notes) values ('TEST-OP-1', 'takeaway', 'operator order');

\ir ../../scripts/demo-sales.sql

do $$
begin
  if (select count(*) from public.orders
      where order_number like 'DEMO-%' and business_date between public._business_date(now()) - 2 and public._business_date(now())) <> 8
      or not exists (select 1 from public.orders where id = (select id from demo_receipts order by order_number limit 1) and notes = 'operator change')
      or exists (select 1 from public.orders where order_number = (select order_number from demo_receipts order by order_number desc limit 1))
      or not exists (select 1 from public.orders where order_number = 'TEST-OP-1' and notes = 'operator order') then
    raise exception 'Reseeding changed an operator edit, recreated a deleted receipt, duplicated records or removed another order';
  end if;
  raise notice 'PASS: nine receipts on three Samarkand days; reseeding preserves edits, deletions and separate orders';
end $$;

rollback;
