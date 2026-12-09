-- Local preview only. The caller runs this in one transaction.
do $$
begin
  if current_database() <> 'cf_preview_demo_sales' then
    raise exception 'demo sales require the dedicated local preview database';
  end if;

  with days as (
    select public._business_date(now()) - offset_days as day
    from generate_series(0, 2) as series(offset_days)
  ), claimed as (
    insert into local_preview.applied (file)
    select 'demo-sales-v1:' || to_char(day, 'YYYY-MM-DD') from days
    on conflict do nothing
    returning right(file, 10)::date as day
  ), demo_orders as (
    select gen_random_uuid() as id, day, receipt, channel, tender, dish, price, delivery,
      case when receipt = 1 then extract(isodow from day)::integer else qty end as quantity,
      least(now(), (day + time '12:00') at time zone 'Asia/Samarkand') as paid_at
    from claimed cross join (values
      (1, 'dine_in', 'cash', 'Демо · Суп с курицей', 18000, 1, 0),
      (2, 'takeaway', 'click_payme', 'Демо · Самса', 14000, 2, 0),
      (3, 'delivery', 'click_payme', 'Демо · Курица с гарниром', 27000, 1, 8000)
    ) as example(receipt, channel, tender, dish, price, qty, delivery)
  ), inserted as (
    insert into public.orders (
      id, order_number, order_type, payment_method, status, payment_status, source,
      business_date, created_at, paid_at, cashier_name, subtotal, discount_amount,
      delivery_fee, total_amount, cash_received, change_amount
    )
    select id, 'DEMO-' || to_char(day, 'YYYYMMDD') || '-' || receipt, channel, tender,
      'completed', 'paid', 'pos', day, paid_at, paid_at, 'Демо', price * quantity, 0,
      delivery, price * quantity + delivery, case when tender = 'cash' then price * quantity end,
      case when tender = 'cash' then 0 end
    from demo_orders
    returning id
  )
  insert into public.order_items (order_id, position, name_snapshot, unit_price, qty, line_total)
  select id, 1, dish, price, quantity, price * quantity from demo_orders join inserted using (id);
end $$;
