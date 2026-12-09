create index if not exists idx_menu_item_history_time on public.menu_item_history(changed_at);

-- Report facts from paid snapshots and recorded catalog events. Old weight input methods stay unknown.
create or replace function public.report_service_patterns(p_token text, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare st public.staff := public._session_staff(p_token);
begin
  if st.role <> 'admin' or st.is_test then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_from is null or p_to is null or p_from < date '0001-01-01' or p_to > date '9999-12-31'
     or p_to < p_from or p_to - p_from > 365 then raise exception 'invalid_report_range' using errcode = '22023'; end if;

  return (
    with paid as (
      select id, items from public.orders
      where source <> 'dev_test' and status <> 'cancelled' and payment_status = 'paid'
        and coalesce(public._business_date(paid_at), business_date, public._business_date(created_at)) between p_from and p_to
    ), lines as (
      select o.id as order_id, nullif(i.item->>'id', '') as product_id,
        left(coalesce(nullif(btrim(i.item->>'name'), ''), 'Без названия'), 100) as name,
        case when i.item->>'weightKg' ~ '^[0-9]{1,2}([.][0-9]{1,3})?$'
             then round((i.item->>'weightKg')::numeric * 1000)::integer end as grams,
        case when i.item->>'price' ~ '^[0-9]{1,10}$' and i.item->>'originalPrice' ~ '^[0-9]{1,10}$'
             then (i.item->>'price')::bigint <> (i.item->>'originalPrice')::bigint end as price_changed,
        i.item->>'weightEntry' as weight_entry, i.item->'weightEdited' = 'true'::jsonb as weight_edited
      from paid o cross join lateral jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end) i(item)
      where jsonb_typeof(i.item) = 'object'
    ), weighted as (
      select * from lines where grams between 1 and 20000
    ), popular as (
      select w.product_id, coalesce(m.name_ru, min(w.name)) as name, w.grams, count(*) as lines, count(distinct w.order_id) as orders
        from weighted w left join public.menu_items m on m.id = w.product_id
       group by w.product_id, m.name_ru, case when w.product_id is null then w.name end, w.grams
       order by lines desc, name, w.grams, w.product_id limit 30
    ), catalog_events as (
      select case
        when old_values is null then 'created'
        when new_values->'isDeleted' = 'true'::jsonb and old_values->'is_deleted' is distinct from 'true'::jsonb then 'archived'
        when new_values->'isDeleted' = 'false'::jsonb and old_values->'is_deleted' = 'true'::jsonb then 'restored'
        else 'edited' end as action
      from public.menu_item_history
      where source = 'pos' and changed_at >= p_from::timestamp at time zone 'Asia/Samarkand'
        and changed_at < (p_to + 1)::timestamp at time zone 'Asia/Samarkand'
    )
    select jsonb_build_object(
      'paid_orders', (select count(*) from paid),
      'recorded_lines', (select count(*) from lines),
      'changed_prices', (select count(*) from lines where price_changed),
      'price_checks', (select count(*) from lines where price_changed is not null),
      'weight', (select jsonb_build_object(
        'lines', count(*), 'preset', count(*) filter (where weight_entry = 'preset'),
        'manual', count(*) filter (where weight_entry = 'manual'),
        'amount', count(*) filter (where weight_entry = 'amount'),
        'edited', count(*) filter (where weight_edited),
        'unknown', count(*) filter (where weight_entry is null or weight_entry not in ('preset','manual','amount'))
      ) from weighted),
      'popular_weights', coalesce((select jsonb_agg(to_jsonb(p) order by p.lines desc, p.name, p.grams, p.product_id) from popular p), '[]'::jsonb),
      'catalog', (select jsonb_build_object(
        'created', count(*) filter (where action = 'created'), 'archived', count(*) filter (where action = 'archived'),
        'restored', count(*) filter (where action = 'restored'), 'edited', count(*) filter (where action = 'edited')
      ) from catalog_events)
    )
  );
end $$;
revoke all on function public.report_service_patterns(text, date, date) from public;
grant execute on function public.report_service_patterns(text, date, date) to anon, authenticated;
