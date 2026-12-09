-- For a dedicated local archive projection only. This file changes no archived rows.
\set ON_ERROR_STOP 1
begin;
do $$ begin
  if current_database() <> 'cf_sales_archive_replay' then
    raise exception 'Use the dedicated local archive projection';
  end if;
end $$;

-- Only staff table structure is restored. The synthetic tests cover actual PIN session authorization.
create function public._session_staff(text) returns public.staff language sql stable as
  $$ select null::public.staff $$;
create function public._business_date(timestamptz) returns date language sql immutable as
  $$ select ($1 at time zone 'Asia/Samarkand')::date $$;

\ir ../migrations/20261003000400_reports.sql
create temp table before_report as
  select public.report_sales('local-projection', '2020-01-01', '2030-12-31') as report;
create temp table before_orders as
  select count(*) as receipts, sum(total_amount) as amount,
         md5(string_agg(md5(row_to_json(o)::text), '' order by id)) as checksum
  from public.orders o;

\ir ../migrations/20261101000100_report_sales_payment_day.sql
create temp table after_report as
  select public.report_sales('local-projection', '2020-01-01', '2030-12-31') as report;

do $$
declare
  original jsonb := (select report from before_report);
  actual jsonb := (select report from after_report);
  expected jsonb;
begin
  select jsonb_agg(jsonb_build_array(day, receipts, amount) order by day)
    into expected
  from (
    select case when paid_at is not null and isfinite(paid_at)
                then (paid_at at time zone 'Asia/Samarkand')::date else business_date end as day,
           count(*) as receipts, sum(total_amount) as amount
    from public.orders
    where payment_status = 'paid' and status <> 'cancelled' and source <> 'dev_test'
    group by 1
  ) days where day between date '2020-01-01' and date '2030-12-31';

  if (select jsonb_agg(jsonb_build_array(d->'day', d->'orders', d->'revenue') order by d->>'day')
      from jsonb_array_elements(actual->'by_day') d) is distinct from expected then
    raise exception 'The report differs from the independent per-day receipt totals';
  end if;
  if original->'by_day' is not distinct from actual->'by_day' then
    raise exception 'The archive did not reproduce the wrong calendar-day attribution';
  end if;
  if original->'totals' is distinct from actual->'totals' then
    raise exception 'Full-period sales or operational totals changed';
  end if;
  if exists (
    select count(*), sum(total_amount), md5(string_agg(md5(row_to_json(o)::text), '' order by id))
    from public.orders o
    except select * from before_orders
  ) then raise exception 'Archived orders changed'; end if;

  raise notice 'PASS: every day matches the receipt ledger, the period totals and receipt checksum are unchanged';
end $$;

select jsonb_build_object(
  'stored_orders', (select receipts from before_orders),
  'paid_receipts', (select report->'totals'->'orders' from after_report),
  'reported_days_before', (select jsonb_array_length(report->'by_day') from before_report),
  'reported_days_after', (select jsonb_array_length(report->'by_day') from after_report)
) as archive_check;
rollback;
