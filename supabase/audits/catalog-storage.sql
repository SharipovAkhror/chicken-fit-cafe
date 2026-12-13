-- Read-only aggregate. Checks Storage metadata for published, available items.
with linked as (
  select distinct substring(image_url from '/storage/v1/object/public/menu-photos/([^?#]+)') as object_name
  from public.menu_items
  where is_deleted is not true and needs_review is not true and available is true
), refs as (
  select object_name, regexp_replace(object_name, '[.](webp|jpg)$', '-t.\1') as thumbnail_name
  from linked where object_name is not null
)
select current_setting('transaction_read_only') as read_only,
       count(*) as referenced_originals,
       count(*) filter (where original.name is null) as missing_originals,
       count(*) filter (where thumbnail_name <> object_name and thumb.name is null
                        and original.name is not null) as missing_thumbnails
from refs r
left join storage.objects original on original.bucket_id = 'menu-photos' and original.name = r.object_name
left join storage.objects thumb on thumb.bucket_id = 'menu-photos' and thumb.name = r.thumbnail_name;
