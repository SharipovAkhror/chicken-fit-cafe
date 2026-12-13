-- Run through a read-only database session. No receipt or staff identities are returned.
with paid as (
  select source, total_amount, business_date as recorded_day, paid_at,
         (paid_at at time zone 'Asia/Samarkand')::date as paid_day,
         data_quality, shift_id
  from public.orders
  where payment_status = 'paid' and status <> 'cancelled' and source <> 'dev_test'
), dated as (
  select p.*, p.recorded_day is distinct from p.paid_day as different_day,
         p.recorded_day = s.business_date as matches_shift
  from paid p left join public.shifts s on s.id = p.shift_id
  where p.paid_at is not null and isfinite(p.paid_at)
    and not coalesce(p.data_quality @> array['payment_date_inferred'], false)
    and not coalesce(p.data_quality @> array['payment_date_unknown'], false)
), split_shifts as (
  select shift_id, count(distinct paid_day) as paid_days
  from dated where shift_id is not null
  group by shift_id
), totals as (
  select day, sum(recorded) as recorded, sum(by_payment) as by_payment
  from (
    select recorded_day as day, total_amount as recorded, 0::bigint as by_payment from dated
    union all
    select paid_day, 0::bigint, total_amount from dated
  ) r
  group by day
)
select jsonb_build_object(
  'observed_at', statement_timestamp(),
  'read_only', current_setting('transaction_read_only'),
  'report_uses_recorded_business_date', (
    select position('business_date between p_from and p_to' in prosrc) > 0
           and prosrc !~ '_business_date\((o\.)?paid_at\)'
    from pg_proc where oid = 'public.report_sales(text,date,date)'::regprocedure
  ),
  'known_payment_day', (select count(*) from dated),
  'different_recorded_day', (select count(*) from dated where different_day),
  'different_recorded_day_total', (select coalesce(sum(total_amount), 0) from dated where different_day),
  'different_day_matching_shift', (select count(*) from dated where different_day and matches_shift),
  'multi_day_shifts', (select count(*) from split_shifts where paid_days > 1),
  'legacy_paid_creation_date_unknown', (
    select count(*) from paid
    where source = 'legacy_rescue' and data_quality @> array['created_at_unknown']
  ),
  'largest_shifted_daily_totals', (
    select coalesce(jsonb_agg(row_to_json(t) order by recorded - by_payment desc), '[]'::jsonb)
    from (select day, recorded, by_payment from totals where recorded > by_payment
          order by recorded - by_payment desc, day limit 5) t
  ),
  'largest_shifted_recorded_days', (
    select coalesce(jsonb_agg(row_to_json(t) order by shifted_total desc, recorded_day), '[]'::jsonb)
    from (
      select recorded_day, count(*) as receipts, sum(total_amount) as recorded_total,
             count(distinct paid_day) as payment_days,
             min(paid_day) as first_payment_day, max(paid_day) as last_payment_day,
             count(distinct shift_id) as shifts,
             count(*) filter (where different_day and matches_shift) as shifted_matching_shift,
             sum(total_amount) filter (where different_day) as shifted_total
      from dated where recorded_day is not null
      group by recorded_day having bool_or(different_day)
      order by shifted_total desc, recorded_day limit 5
    ) t
  ),
  'legacy_paid_unreliable_payment_timestamp', (
    select jsonb_build_object(
      'count', count(*), 'amount', coalesce(sum(total_amount), 0),
      'count_with_both_dates_unreliable', count(*) filter (
        where data_quality @> array['payment_date_unknown']
           or data_quality @> array['payment_date_inferred', 'created_at_unknown']
      )
    )
    from paid
    where source = 'legacy_rescue'
      and (paid_at is null or not isfinite(paid_at)
           or data_quality @> array['payment_date_inferred']
           or data_quality @> array['payment_date_unknown'])
  )
) as sales_dates;
