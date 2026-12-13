update public.menu_items
set image_url = '/menu/' || id || '.webp'
where category_id = 'coffee'
  and id in ('coffee-americano', 'coffee-espresso', 'coffee-double-espresso', 'coffee-cappuccino',
             'coffee-latte', 'coffee-flat-white', 'coffee-macchiato', 'coffee-iced')
  and is_deleted is not true
  and coalesce(btrim(image_url), '') = '';
