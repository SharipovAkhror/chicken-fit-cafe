-- Isolate legacy paid receipts without any reliable date from calendar-day revenue.
create or replace function public.report_sales(p_token text, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare st public.staff := public._session_staff(p_token);
begin
  if st.role not in ('admin', 'cashier') or st.is_test then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_from < date '0001-01-01' or p_to > date '9999-12-31' or p_to < p_from then
    raise exception 'invalid_report_range' using errcode = '22023';
  end if;
  if p_to - p_from > 365 then
    raise exception 'invalid_report_range' using errcode = '22023';
  end if;

  return (
    with undated as (
      select id, total_amount from public.orders
      where source = 'legacy_rescue' and payment_status = 'paid' and status <> 'cancelled'
        and (reopened_at is null or paid_at is null or not isfinite(paid_at))
        and (data_quality @> array['payment_date_unknown']
             or data_quality @> array['payment_date_inferred', 'created_at_unknown'])
    ), paid as (
      select id, source, data_quality, payment_method, cashier_name, paid_at, items, order_type,
             reopened_at, reopen_paid_amount, reopen_paid_method,
             total_amount, subtotal, coalesce(discount_amount, 0) as discount_amount,
             coalesce(delivery_fee, 0) as delivery_fee,
             coalesce(public._business_date(paid_at), business_date, public._business_date(created_at)) as day
        from public.orders
       where source <> 'dev_test' and payment_status = 'paid' and status <> 'cancelled'
         and not exists (select 1 from undated u where u.id = orders.id)
         and coalesce(public._business_date(paid_at), business_date, public._business_date(created_at)) between p_from and p_to
    ), receipt_amounts as (
      select p.*,
             delivery_fee between 0 and total_amount and (delivery_fee = 0 or order_type = 'delivery')
               and discount_amount >= 0
               and (subtotal is null or (subtotal >= discount_amount
                   and subtotal::bigint - discount_amount + delivery_fee = total_amount)) as consistent
        from paid p
    ), operational_counts as (
      select count(*) filter (where status = 'cancelled') as cancelled,
             count(*) filter (where payment_status = 'unpaid' and status <> 'cancelled') as unpaid_open
        from public.orders
       where source <> 'dev_test' and business_date between p_from and p_to
    ), recorded_lines as (
      select oi.order_id, oi.position::bigint as position, oi.id as line_id,
             nullif(oi.menu_item_id, '') as menu_item_id, oi.name_snapshot as name,
             oi.qty, nullif(oi.weight_kg, 0) as weight_kg, oi.line_total::numeric as line_total
        from public.order_items oi join paid p on p.id = oi.order_id
    ), snapshots as (
      -- Первые облачные заказы до появления order_items могут хранить позиции только в JSON.
      select p.id as order_id, s.position, nullif(item->>'id', '') as menu_item_id,
             nullif(btrim(item->>'name'), '') as name,
             case when coalesce(item->>'qty', '1') ~ '^[0-9]{1,7}([.][0-9]{1,3})?$'
                  then coalesce(item->>'qty', '1')::numeric end as qty,
             case when item->>'weightKg' ~ '^[0-9]{1,7}([.][0-9]{1,3})?$'
                  then nullif((item->>'weightKg')::numeric, 0) end as weight_kg,
             case when item->>'price' ~ '^[0-9]{1,10}([.][0-9]{1,3})?$'
                  then (item->>'price')::numeric end as price
        from paid p
        cross join lateral jsonb_array_elements(case when jsonb_typeof(p.items) = 'array' then p.items else '[]'::jsonb end)
          with ordinality as s(item, position)
       where not exists (select 1 from recorded_lines l where l.order_id = p.id)
    ), lines as (
      select * from recorded_lines
      union all
      select s.order_id, s.position, null::uuid, s.menu_item_id, s.name, s.qty, s.weight_kg, round(s.price * s.qty)
        from snapshots s
    ), line_gross as (
      select order_id, sum(line_total) as gross, count(*) as line_count,
             bool_and(line_id is null) as from_snapshot,
             bool_and(nullif(btrim(name), '') is not null and qty is not null and qty > 0
               and line_total is not null and line_total >= 0 and (weight_kg is null or weight_kg >= 0)) as valid_lines
        from lines group by order_id
    ), checked as (
      select p.*, g.gross, g.from_snapshot,
             case when p.consistent then p.delivery_fee else 0 end as delivery,
             case
               when not p.consistent then false
               when g.order_id is null then null -- Receipt has no item details.
               else g.valid_lines and g.gross >= p.discount_amount
                 and (p.subtotal is null or g.gross = p.subtotal)
                 and g.gross - p.discount_amount + p.delivery_fee = p.total_amount
                 and case when not g.from_snapshot and jsonb_typeof(p.items) = 'array'
                   then jsonb_array_length(p.items) in (0, g.line_count) else true end
             end as verified_item_totals
        from receipt_amounts p left join line_gross g on g.order_id = p.id
    ), running_lines as (
      select l.*, p.paid_at, p.total_amount - p.delivery as items_net, p.gross,
             sum(l.line_total) over (partition by l.order_id order by l.position, l.line_id rows unbounded preceding) as running_gross
        from lines l join checked p on p.id = l.order_id
       where p.verified_item_totals
    ), item_stats as (
      select menu_item_id, case when menu_item_id is null then name end as unlinked_name,
             (array_agg(name order by paid_at desc nulls last, order_id, position, line_id))[1] as snapshot_name,
             sum(qty) as qty, sum(qty) filter (where weight_kg is null) as portion_qty,
             sum(qty * weight_kg) as weight_kg, sum(line_total)::bigint as gross,
             -- Разность округлённых накопительных сумм сохраняет каждый сум заказа.
             sum(case when gross > 0 then
               round(running_gross * items_net / gross) - round((running_gross - line_total) * items_net / gross)
               else 0 end)::bigint as net
        from running_lines group by menu_item_id, case when menu_item_id is null then name end
    ), by_item as (
      select coalesce('menu:' || i.menu_item_id, 'name:' || i.unlinked_name) as id,
             coalesce(m.name_ru, i.snapshot_name) as name, i.qty, coalesce(i.portion_qty, 0) as portion_qty,
             coalesce(i.weight_kg, 0) as weight_kg, i.gross, i.net
        from item_stats i left join public.menu_items m on m.id = i.menu_item_id
    ), by_day as (
      select day, count(*) as orders, sum(total_amount) as revenue,
             coalesce(sum(total_amount) filter (where payment_method = 'cash'), 0) as cash,
             coalesce(sum(total_amount) filter (where payment_method = 'click_payme'), 0) as click,
             coalesce(sum(total_amount) filter (where payment_method is null or payment_method not in ('cash', 'click_payme')), 0) as other_payment,
             sum(delivery) as delivery, sum(discount_amount) as discounts,
             count(*) filter (where source = 'legacy_rescue') as legacy_orders,
             count(*) filter (where cardinality(data_quality) > 0) as flagged_orders
         from checked group by day
    ), by_channel as (
      select order_type, count(*) as orders, sum(total_amount) as revenue
        from paid group by order_type
    ), unallocated as (
      select count(*) as orders, coalesce(sum(p.total_amount - p.delivery), 0) as amount
        from checked p
       where p.verified_item_totals is not true and p.total_amount <> p.delivery
    )
    select jsonb_build_object(
      'from', p_from, 'to', p_to, 'as_of', statement_timestamp(),
      'totals', jsonb_build_object(
        'orders', (select count(*) from paid),
        'revenue', (select coalesce(sum(revenue), 0) from by_day),
        'cash', (select coalesce(sum(cash), 0) from by_day),
        'click', (select coalesce(sum(click), 0) from by_day),
        'other_payment', (select coalesce(sum(other_payment), 0) from by_day),
        'discounts', (select coalesce(sum(discounts), 0) from by_day),
        'delivery', (select coalesce(sum(delivery), 0) from by_day),
        'unallocated', (select amount from unallocated),
        'cancelled', (select cancelled from operational_counts),
        'unpaid_open', (select unpaid_open from operational_counts)),
      'by_day', coalesce((select jsonb_agg(d order by d.day) from by_day d), '[]'::jsonb),
      'by_channel', coalesce((select jsonb_agg(c order by c.order_type) from by_channel c), '[]'::jsonb),
      'by_item', coalesce((select jsonb_agg(i order by i.net desc, i.id) from by_item i), '[]'::jsonb),
      'by_cashier', coalesce((select jsonb_agg(c order by c.revenue desc, c.cashier) from (
          select coalesce(cashier_name, 'неизвестен') as cashier, count(*) as orders, sum(total_amount) as revenue
            from paid group by coalesce(cashier_name, 'неизвестен')) c), '[]'::jsonb),
      'quality', jsonb_build_object(
        'legacy_orders', (select count(*) from paid where source = 'legacy_rescue'),
        'flagged_orders', (select count(*) from paid where cardinality(data_quality) > 0),
        'flags', coalesce((select jsonb_object_agg(f, n) from (
            select unnest(data_quality) f, count(*) n from paid group by 1) q), '{}'::jsonb),
        'unknown_cashier', (select count(*) from paid where cashier_name is null),
        'undated_legacy_orders', (select count(*) from undated),
        'undated_legacy_amount', (select coalesce(sum(total_amount), 0) from undated),
        'paid_date_inferred', (select count(*) from paid where paid_at is null
          or (reopened_at is null and data_quality @> array['payment_date_inferred'])),
        'reopened_orders', (select count(*) from paid where reopened_at is not null),
        'mixed_tender_reopens', (select count(*) from paid where reopened_at is not null and reopen_paid_amount > 0
           and reopen_paid_method is not null and payment_method is distinct from reopen_paid_method),
        'unallocated_orders', (select orders from unallocated),
        'inconsistent_item_orders', (select count(*) from checked where verified_item_totals is false),
        'snapshot_item_orders', (select count(*) from checked where verified_item_totals and from_snapshot),
        'earliest_legacy_day', (select min(business_date) from public.orders where source = 'legacy_rescue'),
        'earliest_any_day', (select min(business_date) from public.orders where source <> 'dev_test')))
  );
end $$;
