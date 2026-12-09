-- Run with supabase db query --read-only. Returns catalogue IDs and historical use counts only.
select m.id, m.category_id, m.price, m.available, m.is_deleted, m.needs_review, count(o.id)::int as historical_orders
from public.menu_items m
left join public.orders o on exists (
  select 1
  from jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end) i
  where i->>'id' = m.id
)
where m.category_id = 'coffee'
  or m.name_ru ~* '(кофе|кофэ|американо|эспрессо|капучин|латте|флэт|макиато|маккиато)'
group by m.id, m.category_id, m.price, m.available, m.is_deleted, m.needs_review
order by m.category_id, m.id;
