-- Old tills can see priced products but omit the selection when sending an order.
create or replace function public._guard_priced_order_items()
returns trigger language plpgsql set search_path = '' as $$
declare
  previous_items jsonb := '[]';
begin
  if current_setting('pos.validate_priced_order_items', true) is distinct from 'yes'
     or jsonb_typeof(new.items) is distinct from 'array' then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if new.items is not distinct from old.items then return new; end if;
    if jsonb_typeof(old.items) = 'array' then previous_items := old.items; end if;
  end if;

  -- Only enforce selection on additional quantities. A prior unsized sale can
  -- still be saved or paid, including when the catalog acquired sizes since then.
  -- Sized snapshots are independent of current prices and available options.
  if exists (
    select 1
    from (
      select item, 1 as delta from jsonb_array_elements(new.items) as i(item)
      union all
      select item, -1 from jsonb_array_elements(previous_items) as i(item)
    ) i
    join public.menu_items m on m.id = i.item->>'id'
    where m.options ? 'pricedVariants'
      and (jsonb_typeof(i.item->'pricedVariantId') is distinct from 'string'
        or i.item->>'pricedVariantId' !~ '^[a-z0-9-]{1,64}$')
    group by i.item - 'qty'
    having sum(i.delta * case when i.item->>'qty' ~ '^[0-9]{1,9}$'
      then greatest((i.item->>'qty')::integer, 1) else 1 end) > 0
  ) then
    raise exception 'Выберите размер напитка. Обновите кассу и добавьте позицию заново.' using errcode = '22023';
  end if;
  return new;
end $$;

revoke all on function public._guard_priced_order_items() from public, anon, authenticated, service_role;
drop trigger if exists guard_priced_order_items on public.orders;
create trigger guard_priced_order_items before insert or update of items on public.orders
for each row execute function public._guard_priced_order_items();

do $$
begin
  if to_regprocedure('public.pos_apply_mutation_before_priced_items(text,uuid,text,jsonb)') is null then
    alter function public.pos_apply_mutation(text, uuid, text, jsonb) rename to pos_apply_mutation_before_priced_items;
  end if;
end $$;

create or replace function public.pos_apply_mutation(p_token text, p_mutation_id uuid, p_kind text, p_payload jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  previous_validation text := coalesce(current_setting('pos.validate_priced_order_items', true), '');
  response jsonb;
begin
  -- Put the guard after duplicate detection and behind the existing order locks
  -- by enabling it for the writes made by the ordinary save path.
  if p_kind is distinct from 'order.upsert' or p_payload->'_backupRestore' = 'true'::jsonb then
    return public.pos_apply_mutation_before_priced_items(p_token, p_mutation_id, p_kind, p_payload);
  end if;
  perform set_config('pos.validate_priced_order_items', 'yes', true);
  response := public.pos_apply_mutation_before_priced_items(p_token, p_mutation_id, p_kind, p_payload);
  perform set_config('pos.validate_priced_order_items', previous_validation, true);
  return response;
end $$;

revoke all on function public.pos_apply_mutation_before_priced_items(text, uuid, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.pos_apply_mutation(text, uuid, text, jsonb) from public;
grant execute on function public.pos_apply_mutation(text, uuid, text, jsonb) to anon, authenticated;
