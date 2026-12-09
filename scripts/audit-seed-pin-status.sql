-- Compare seeded credentials inside the authorized database. Return counts only.
with seeded as (
  select (regexp_match(statements[1],
           $pattern$from[[:space:]]+\(values[[:space:]]+(.*?)\)[[:space:]]+as[[:space:]]+v\(name,[[:space:]]*role,[[:space:]]*pin\)$pattern$))[1] as body
  from supabase_migrations.schema_migrations
  where version = '20261003000700' and name = 'seed_reference' and cardinality(statements) = 1
    and md5(statements[1]) = '25bc23c91bde928cdcd22e87c9256a63'
), defaults as (
  select fields[1] as name, fields[3] as pin
  from seeded cross join lateral regexp_matches(body,
    $pattern$\('([^']+)'[[:space:]]*,[[:space:]]*'([^']+)'[[:space:]]*,[[:space:]]*'([^']+)'\)$pattern$, 'g') as fields
), staff as (
  select name, pin_hash, pin_changed_at from public.staff where is_active and not is_test
), gate as (
  select current_setting('transaction_read_only') = 'on'
    and (select count(*) = 4 and count(distinct name) = 4 from defaults)
    and not exists (select 1 from staff where pin_hash is null or pin_hash !~ '^\$2a\$10\$[./A-Za-z0-9]{53}$')
    as verified_input
)
select jsonb_build_object(
  'read_only', current_setting('transaction_read_only'),
  'verified_input', verified_input,
  'active_staff', (select count(*) from staff),
  'active_missing_rotation_stamp', (select count(*) from staff where pin_changed_at is null),
  'active_seed_matches', case when verified_input then (
    select count(*) from staff s where exists (
      select 1 from defaults d where s.pin_hash = extensions.crypt(d.pin, s.pin_hash)
    )
  ) end
) as pin_audit from gate;
