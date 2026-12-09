\set ON_ERROR_STOP 1
begin;

do $$
declare
  v_drink record;
  v_prices integer[];
begin
  if (select title_en from public.categories where id = 'coffee') is distinct from 'Coffee'
    or (select count(*) from public.menu_items where category_id = 'coffee') <> 8 then
    raise exception 'FAIL: expected eight items under Coffee';
  end if;
  for v_drink in
    select id, price, options, kind, is_kitchen from public.menu_items where category_id = 'coffee'
  loop
    select array_agg(v_drink.price + (v.value->>'surcharge')::integer order by v.ordinality)
      into v_prices
      from jsonb_array_elements(v_drink.options->'pricedVariants') with ordinality v
      where v.value->>'label' in ('M', 'L', 'XL');
    if v_drink.kind <> 'portion' or v_drink.is_kitchen
      or v_prices is distinct from (case when v_drink.id in ('coffee-americano', 'coffee-espresso')
        then array[15000,17000,20000] else array[19000,21000,24000] end)
      or jsonb_array_length(v_drink.options->'pricedVariants') <> 3 then
      raise exception 'FAIL: coffee prices % %', v_drink.id, v_prices;
    end if;
  end loop;
  begin
    update public.menu_items set options = '{"pricedVariants":[{"id":"m","label":"M","surcharge":0},{"id":"m","label":"L","surcharge":2000}]}'
      where id = 'coffee-espresso';
    raise exception 'FAIL: duplicate variants passed constraints';
  exception when check_violation then null;
  end;
  begin
    update public.menu_items set kind = 'weighted' where id = 'coffee-espresso';
    raise exception 'FAIL: priced weighted variants passed constraints';
  exception when check_violation then null;
  end;
end;
$$;

set local role anon;
do $$
begin
  if not exists (
    select from jsonb_array_elements(public.public_menu()->'items') p(item)
    where item->>'id' = 'coffee-espresso'
      and item->'priced_variants' @> '[{"id":"xl","label":"XL","surcharge":5000}]'
  ) then raise exception 'FAIL: published variant prices missing'; end if;
end;
$$;
reset role;

update public.categories set title_ru = 'Кофе стойки' where id = 'coffee';
update public.menu_items set price = 16000 where id = 'coffee-espresso';
update public.menu_items set id = 'venue-latte' where id = 'coffee-latte';
\ir ../migrations/20261207004000_priced_catalog_variants.sql

do $$
begin
  if (select title_ru from public.categories where id = 'coffee') is distinct from 'Кофе стойки'
    or (select price from public.menu_items where id = 'coffee-espresso') is distinct from 16000
    or exists (select from public.menu_items where id = 'coffee-latte')
    or not exists (select from public.menu_items where id = 'venue-latte') then
    raise exception 'FAIL: reseeding overwrote an existing category, price, or same-name item';
  end if;
  raise notice 'OK: coffee prices, type constraints, public menu, and conflict-safe reseeding';
end;
$$;
rollback;
