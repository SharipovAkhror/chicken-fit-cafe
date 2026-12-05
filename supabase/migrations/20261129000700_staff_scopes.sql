create or replace function public.pos_pull(p_token text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  since timestamptz := coalesce(p_since, '-infinity'::timestamptz);
  horizon date := public._business_date(now()) - 2;
begin
  return jsonb_build_object(
    'server_time', now(),
    'staff', jsonb_build_object('id', st.id, 'name', st.name, 'role', st.role),
    'orders', coalesce((select jsonb_agg(case when st.role = 'kitchen' then jsonb_build_object(
        'id', o.id, 'order_number', o.order_number, 'order_type', o.order_type,
        'table_id', o.table_id, 'table_number', o.table_number, 'status', o.status,
        'payment_status', o.payment_status, 'kitchen_sent_at', o.kitchen_sent_at,
        'created_at', o.created_at, 'updated_at', o.updated_at, 'source', o.source,
        'items', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'id', i.item->'id', 'name', i.item->'name', 'qty', i.item->'qty', 'weightKg', i.item->'weightKg',
          'notes', i.item->'notes', 'garnishMix', i.item->'garnishMix', 'isKitchen', true)) order by i.position)
            from jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end)
              with ordinality as i(item, position)
           where o.status in ('sent', 'cooking', 'ready') and i.item->>'isKitchen' = 'true'), '[]'::jsonb))
        else to_jsonb(o) end order by o.created_at) from public.orders o
      where o.updated_at > since and (o.source = 'dev_test') = st.is_test
        and case when st.role = 'kitchen' then p_since is not null or o.status in ('sent', 'cooking', 'ready')
                 else o.business_date >= horizon or (o.payment_status = 'unpaid' and o.status <> 'cancelled') end), '[]'::jsonb),
    'shifts', coalesce((select jsonb_agg(to_jsonb(s) order by s.opened_at) from public.shifts s
      where st.role <> 'kitchen' and s.updated_at > since and (s.source = 'dev_test') = st.is_test
        and (s.business_date >= horizon - 30 or s.status = 'open')), '[]'::jsonb),
    'menu', coalesce((select jsonb_agg(to_jsonb(m) order by m.sort_order) from public.menu_items m
      where st.role <> 'kitchen' and m.updated_at > since), '[]'::jsonb),
    'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.sort_order) from public.categories c
      where st.role <> 'kitchen' and c.updated_at > since), '[]'::jsonb),
    'tables', coalesce((select jsonb_agg(to_jsonb(t) order by t.sort_order) from public.dining_tables t where t.is_active), '[]'::jsonb)
  );
end $$;

create or replace function public.pos_apply_mutation(p_token text, p_mutation_id uuid, p_kind text, p_payload jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  prev jsonb;
  res jsonb;
  v_id uuid;
  v_status text;
begin
  if st.role = 'kitchen' and p_kind is distinct from 'order.set_status' then
    raise exception 'forbidden for kitchen staff' using errcode = '42501';
  end if;
  if st.is_test and p_kind not in ('order.upsert', 'order.set_status', 'order.cancel', 'shift.upsert') then
    raise exception 'forbidden for test staff';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_mutation_id::text, 2601130));
  select result into prev from public.applied_mutations where mutation_id = p_mutation_id;
  if found then
    return jsonb_build_object('duplicate', true, 'result', prev);
  end if;

  if p_kind in ('order.upsert', 'order.cancel', 'order.set_status', 'legacy.order', 'shift.upsert', 'legacy.shift') then
    v_id := (p_payload->>'id')::uuid;
    perform pg_advisory_xact_lock(hashtextextended(v_id::text, 2601129));
  end if;
  if p_kind in ('order.upsert', 'order.cancel', 'legacy.order') and exists (
    select 1 from public.orders where id = v_id and (source = 'dev_test') <> st.is_test
  ) then raise exception 'forbidden outside order scope' using errcode = '42501'; end if;
  if p_kind in ('shift.upsert', 'legacy.shift') and exists (
    select 1 from public.shifts where id = v_id and (source = 'dev_test') <> st.is_test
  ) then raise exception 'forbidden outside shift scope' using errcode = '42501'; end if;

  case p_kind
    when 'order.upsert' then
      res := public._upsert_order(p_payload, st, case when st.is_test then 'dev_test' else 'pos' end, false);
    when 'order.cancel' then
      res := public._cancel_order(p_payload, st);
    when 'order.set_status' then
      v_status := p_payload->>'status';
      update public.orders set status = case when v_status = 'served' and payment_status = 'paid' then 'completed' else v_status end,
             version = version + 1, updated_at = clock_timestamp()
       where id = v_id and (source = 'dev_test') = st.is_test and status <> 'cancelled' and v_status <> 'cancelled'
         and (st.role <> 'kitchen' or (status = 'sent' and v_status = 'cooking') or (status = 'cooking' and v_status = 'ready')
           or (status = 'ready' and (v_status = 'served' or (v_status = 'completed' and payment_status = 'paid'))));
      if found then
        insert into public.order_events(order_id, type, payload, staff_id)
        values (v_id, 'status', p_payload, st.id);
        res := jsonb_build_object('id', v_id);
      else
        res := jsonb_build_object('id', v_id, 'ignored', 'order_status_not_changed');
      end if;
    when 'shift.upsert' then
      res := public._upsert_shift(p_payload, st, false);
      if st.is_test then update public.shifts set source = 'dev_test' where id = v_id and source = 'pos'; end if;
    when 'table.upsert' then
      if st.role <> 'admin' then raise exception 'forbidden'; end if;
      res := public._upsert_table(p_payload);
    when 'menu.upsert' then
      res := public._upsert_menu_item(p_payload, st, 'pos');
    when 'legacy.order' then
      res := public._upsert_order(p_payload, st, 'legacy_rescue', true);
    when 'legacy.shift' then
      res := public._upsert_shift(p_payload, st, true);
    when 'legacy.menu' then
      res := public._upsert_menu_item(p_payload, st, 'legacy_rescue');
    else
      raise exception 'unknown mutation kind: %', p_kind;
  end case;

  insert into public.applied_mutations(mutation_id, kind, staff_id, result)
  values (p_mutation_id, p_kind, st.id, res);
  return jsonb_build_object('duplicate', false, 'result', res);
end $$;
