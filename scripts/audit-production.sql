-- Aggregate inventory for the Supabase CLI read-only query.
select jsonb_build_object(
  'checked_at', now(),
  'transaction_read_only', current_setting('transaction_read_only'),
  'database_bytes', pg_database_size(current_database()),
  'migration_history', (
    select jsonb_agg(jsonb_build_object(
      'version', version,
      'name', name,
      'sql_md5', md5(array_to_string(statements, E'\n')),
      'unquoted_sql_md5', case
        when name = 'line_sanity' and cardinality(statements) = 1
          and statements[1] !~ '["''$]|--|/\*'
        then md5(btrim(regexp_replace(statements[1], '\s+', ' ', 'g')))
      end
    ) order by version)
    from supabase_migrations.schema_migrations
  ),
  'line_checks', (
    select jsonb_agg(jsonb_build_object(
      'name', conname, 'definition', pg_get_constraintdef(oid), 'validated', convalidated
    ) order by conname)
    from pg_constraint
    where conrelid in ('public.orders'::regclass, 'public.order_items'::regclass)
      and conname in ('order_items_sane_qty', 'order_items_sane_weight', 'order_items_sane_line_total', 'orders_sane_total')
  ),
  'backup_20261007', (
    select jsonb_build_object(
      'tables', count(*),
      'bytes', coalesce(sum(pg_total_relation_size(c.oid)), 0)
    )
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'backup_20261007' and c.relkind in ('r', 'p')
  ),
  'order_sources', (
    select jsonb_object_agg(source, copies)
    from (select source, count(*) as copies from public.orders group by source) by_source
  ),
  'test_orders_without_author', (
    select count(*) from public.orders where source = 'dev_test' and created_by is null
  ),
  'active_staff', (
    select jsonb_build_object(
      'live', count(*) filter (where is_active and not is_test),
      'live_without_pin_change_timestamp', count(*) filter (
        where is_active and not is_test and pin_changed_at is null
      ),
      'test', count(*) filter (where is_active and is_test)
    )
    from public.staff
  ),
  'menu_photos', (
    select jsonb_build_object('objects', count(*), 'bytes', coalesce(sum((metadata->>'size')::bigint), 0))
    from storage.objects where bucket_id = 'menu-photos'
  )
) as inventory;
