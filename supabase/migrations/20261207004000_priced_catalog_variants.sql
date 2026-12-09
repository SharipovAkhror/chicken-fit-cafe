-- Existing unpriced variants and add-ons retain their shape.
create or replace function public._valid_priced_menu_variants(p_options jsonb, p_kind text, p_price integer)
returns boolean
language plpgsql immutable
set search_path = ''
as $$
declare
  v_choices jsonb;
  v_choice jsonb;
  v_id text;
  v_label text;
  v_surcharge numeric;
  v_ids text[] := '{}';
  v_labels text[] := '{}';
  v_base boolean := false;
begin
  if p_options is null or not (p_options ? 'pricedVariants') then return true; end if;
  if p_kind is distinct from 'portion' or p_price is null or p_price <= 0 then return false; end if;
  if p_options ? 'variants' and p_options->'variants' not in ('null'::jsonb, '[]'::jsonb) then return false; end if;
  v_choices := p_options->'pricedVariants';
  if jsonb_typeof(v_choices) is distinct from 'array' then return false; end if;
  if jsonb_array_length(v_choices) not between 1 and 8 then return false; end if;
  for v_choice in select value from jsonb_array_elements(v_choices) loop
    if jsonb_typeof(v_choice) is distinct from 'object'
      or jsonb_typeof(v_choice->'id') is distinct from 'string'
      or jsonb_typeof(v_choice->'label') is distinct from 'string'
      or jsonb_typeof(v_choice->'surcharge') is distinct from 'number' then return false; end if;
    v_id := v_choice->>'id';
    v_label := lower(btrim(regexp_replace(v_choice->>'label', '\s+', ' ', 'g')));
    v_surcharge := (v_choice->>'surcharge')::numeric;
    if v_id !~ '^[a-z0-9-]{1,64}$' or char_length(v_label) not between 1 and 40
      or v_id = any(v_ids) or v_label = any(v_labels)
      or v_surcharge < 0 or v_surcharge <> trunc(v_surcharge) or p_price + v_surcharge > 50000000 then
      return false;
    end if;
    v_ids := array_append(v_ids, v_id);
    v_labels := array_append(v_labels, v_label);
    v_base := v_base or v_surcharge = 0;
  end loop;
  return v_base;
end;
$$;
revoke execute on function public._valid_priced_menu_variants(jsonb, text, integer) from public, anon, authenticated;

do $$
begin
  if not exists (select 1 from pg_constraint where conrelid = 'public.menu_items'::regclass and conname = 'menu_items_priced_variants') then
    alter table public.menu_items add constraint menu_items_priced_variants
      check (public._valid_priced_menu_variants(options, kind, price));
  end if;
end;
$$;

-- Release the POS build with the size selector alongside this seed.
insert into public.categories (id, title_ru, title_uz, title_en, sort_order)
values ('coffee', 'Кофе', 'Qahva', 'Coffee', 90)
on conflict (id) do nothing;

insert into public.menu_items (id, category_id, name_ru, name_uz, name_en, price, kind, unit, is_kitchen, sort_order, options)
select new_item.id, 'coffee', new_item.ru, new_item.uz, new_item.en, new_item.price, 'portion', 'portion', false, new_item.sort_order,
       '{"pricedVariants":[{"id":"m","label":"M","surcharge":0},{"id":"l","label":"L","surcharge":2000},{"id":"xl","label":"XL","surcharge":5000}]}'::jsonb
from (values
  ('coffee-americano', 'Американо', 'Amerikano', 'Americano', 15000, 1),
  ('coffee-espresso', 'Эспрессо', 'Espresso', 'Espresso', 15000, 2),
  ('coffee-double-espresso', 'Двойной эспрессо', 'Ikki porsiya espresso', 'Double Espresso', 19000, 3),
  ('coffee-cappuccino', 'Капучино', 'Kapuchino', 'Cappuccino', 19000, 4),
  ('coffee-latte', 'Латте', 'Latte', 'Latte', 19000, 5),
  ('coffee-flat-white', 'Флэт уайт', 'Flet uayt', 'Flat White', 19000, 6),
  ('coffee-macchiato', 'Макиато', 'Makiato', 'Macchiato', 19000, 7),
  ('coffee-iced', 'Айс-кофе', 'Muzli qahva', 'Iced Coffee', 19000, 8)
) as new_item(id, ru, uz, en, price, sort_order)
where not exists (
  select 1 from public.menu_items existing
  where existing.category_id = 'coffee' and existing.is_deleted is not true
    and lower(btrim(existing.name_ru)) = lower(new_item.ru)
)
on conflict (id) do nothing;

-- Guest reads only the price choices, alongside the existing public fields.
create or replace function public.public_menu()
returns jsonb language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'categories', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'title_ru', c.title_ru, 'title_uz', c.title_uz, 'title_en', c.title_en,
        'sort_order', c.sort_order) order by c.sort_order, c.id)
      from public.categories c where c.is_active is not false), '[]'::jsonb),
    'items', coalesce((
      select jsonb_agg(jsonb_build_object('id', m.id, 'category_id', m.category_id, 'name_ru', m.name_ru, 'name_uz', m.name_uz,
        'name_en', m.name_en, 'description_ru', m.description_ru, 'price', m.price, 'price_per_kg', m.price_per_kg, 'unit', m.unit,
        'image_url', m.image_url, 'available', m.available, 'weight', m.weight, 'kcal', m.kcal, 'sort_order', m.sort_order,
        'priced_variants', m.options->'pricedVariants')
        order by m.sort_order, m.id)
      from public.menu_items m
      where m.is_deleted is not true and m.needs_review is not true and m.category_id is not null), '[]'::jsonb));
$$;
revoke execute on function public.public_menu() from public;
grant execute on function public.public_menu() to anon, authenticated;
