-- Opening at or after 23:00 explicitly starts an after-hours drawer.
create or replace function public._planned_drawer_close(p_opened_at timestamptz)
returns timestamptz language sql immutable strict set search_path = '' as $$
  select case when (p_opened_at at time zone 'Asia/Samarkand')::time < time '23:00'
    then (public._business_date(p_opened_at) + time '23:00') at time zone 'Asia/Samarkand'
    else (public._business_date(p_opened_at) + 1 + time '06:00') at time zone 'Asia/Samarkand' end
$$;
revoke all on function public._planned_drawer_close(timestamptz) from public, anon, authenticated;

create or replace function public._tender_cutoff(s public.shifts, enforce_schedule boolean)
returns timestamptz language sql stable set search_path = '' as $$
  select coalesce(least(s.closed_at,
    case when enforce_schedule and s.source = 'pos' then public._planned_drawer_close(s.opened_at) end),
    'infinity'::timestamptz)
$$;
revoke all on function public._tender_cutoff(public.shifts, boolean) from public, anon, authenticated;

-- For a receipt without a recorded shift, attribute POS tender by payment time.
create or replace function public._drawer_activity_at(o public.orders, drawer_source text)
returns timestamptz language sql stable set search_path = '' as $$
  select coalesce(case when drawer_source = 'pos' and o.source = 'pos' and o.payment_status = 'paid' then o.paid_at end, o.created_at)
$$;
revoke all on function public._drawer_activity_at(public.orders, text) from public, anon, authenticated;

create or replace function public._shift_summary(p_shift uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with s as (select * from public.shifts where id = p_shift),
  o as (
    select o.* from public.orders o, s
     where (o.source = 'dev_test') = (s.source = 'dev_test')
       and (o.shift_id = s.id
            or (o.shift_id is null and public._drawer_activity_at(o, s.source) >= s.opened_at
                and public._drawer_activity_at(o, s.source) < coalesce(s.closed_at, now())))
  ),
  paid as (select * from o where payment_status = 'paid' and status <> 'cancelled'),
  drawer as (
    select
      (select coalesce(sum(total_amount), 0) from paid where payment_method = 'cash') as cash_sales,
      (select coalesce(sum(reopen_paid_amount), 0) from o
       where payment_status = 'unpaid' and reopened_at is not null and reopen_paid_method = 'cash') as retained_cash,
      (select coalesce(sum(o.reopen_paid_amount), 0) from public.orders o, s
       where o.reopen_refund_shift_id = s.id and o.reopen_paid_method = 'cash') as refunded_cash
  ),
  items as (
    select oi.name_snapshot as name, sum(oi.qty) as qty, sum(oi.line_total) as revenue
      from public.order_items oi join paid on paid.id = oi.order_id
     group by oi.name_snapshot order by sum(oi.line_total) desc limit 15
  )
  select jsonb_build_object(
    'shift_id', (select id from s),
    'number', (select number from s),
    'cashier_name', (select cashier_name from s),
    'opened_at', (select opened_at from s),
    'closed_at', (select closed_at from s),
    'initial_cash', (select initial_cash from s),
    'counted_cash', (select counted_cash from s),
    'orders_count', (select count(*) from paid),
    'total_revenue', (select coalesce(sum(total_amount), 0) from paid),
    'cash_revenue', cash_sales,
    'click_revenue', (select coalesce(sum(total_amount), 0) from paid where payment_method = 'click_payme'),
    'discount_total', (select coalesce(sum(coalesce(discount_amount, 0)), 0) from paid),
    'retained_cash', retained_cash,
    'refunded_cash', refunded_cash,
    'expected_cash', (select initial_cash from s) + cash_sales + retained_cash - refunded_cash,
    'dine_in', (select count(*) from paid where order_type = 'dine_in'),
    'takeaway', (select count(*) from paid where order_type = 'takeaway'),
    'delivery', (select count(*) from paid where order_type = 'delivery'),
    'cancelled_count', (select count(*) from o where status = 'cancelled'),
    'unpaid_open_count', (select count(*) from o where payment_status = 'unpaid' and status <> 'cancelled'),
    'top_items', coalesce((select jsonb_agg(items) from items), '[]'::jsonb),
    'quality', jsonb_build_object(
      'inferred_shift', (select count(*) from o where shift_id is null),
      'legacy_orders', (select count(*) from o where source = 'legacy_rescue'),
      'flagged_orders', (select count(*) from o where cardinality(data_quality) > 0)),
    'legacy_totals', (select legacy_totals from s),
    'computed_at', now())
  from drawer
$$;

create or replace function public._roll_operational_shift(p_staff public.staff, p_at timestamptz)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  local_day date := public._business_date(p_at);
  start_at timestamptz := (local_day + time '17:00') at time zone 'Asia/Samarkand';
  end_at timestamptz := (local_day + time '23:00') at time zone 'Asia/Samarkand';
  changed uuid[] := '{}';
  due record;
  last_tender timestamptz;
  opened uuid;
  missed date;
  cutoff_start timestamptz;
  cutoff_end timestamptz;
begin
  if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_staff.is_test then return '[]'::jsonb; end if;
  perform pg_advisory_xact_lock(413328501);
  -- Checkout takes this row lock before inserting a receipt. Read tender evidence
  -- in a separate statement after the lock so a just-committed checkout is visible.
  for due in
    select s.id, public._planned_drawer_close(s.opened_at) as cutoff
    from public.shifts s where s.status = 'open' and s.source = 'pos'
      and public._planned_drawer_close(s.opened_at) <= p_at
    order by s.id for no key update
  loop
    select max(t.paid_at) into last_tender from (
      select o.paid_at from public.orders o
      where o.shift_id = due.id and o.source = 'pos' and o.payment_status = 'paid' and o.paid_at >= due.cutoff
      union all
      select (e.payload->>'paid_at')::timestamptz from public.orders o
      join public.order_events e on e.order_id = o.id and e.type = 'reopened'
      where o.shift_id = due.id and o.source = 'pos' and o.reopened_at is not null
        and (e.payload->>'paid_at')::timestamptz >= due.cutoff
    ) t;
    -- Previously accepted tenders keep their receipt and belong inside [opened_at, closed_at).
    update public.shifts set status = 'closed', closed_at = greatest(due.cutoff, last_tender + interval '1 microsecond'),
      updated_at = clock_timestamp(), version = version + 1 where id = due.id;
    changed := array_append(changed, due.id);
  end loop;

  -- Recover a missed operational day once recorded orders arrive from an offline till.
  for missed in
    select distinct public._business_date(activity.at) as day from public.orders o
    cross join lateral (values (public._drawer_activity_at(o, 'pos'))) as activity(at)
    where o.source = 'pos' and o.shift_id is null
      and public._business_date(activity.at) between greatest(local_day - 30, (select active_from from public.operational_shift_config)) and local_day
      and (activity.at at time zone 'Asia/Samarkand')::time >= time '17:00'
      and (activity.at at time zone 'Asia/Samarkand')::time < time '23:00'
      and (public._business_date(activity.at) + time '23:00') at time zone 'Asia/Samarkand' <= p_at
    order by day
  loop
    cutoff_start := (missed + time '17:00') at time zone 'Asia/Samarkand';
    cutoff_end := (missed + time '23:00') at time zone 'Asia/Samarkand';
    if exists (select 1 from public.shifts where source = 'pos'
      and (auto_window = missed or (opened_at < cutoff_end and (closed_at is null or closed_at > cutoff_start)))) then
      continue;
    end if;
    insert into public.shifts(id, number, business_date, opened_at, closed_at, opened_by, cashier_name, auto_window, status)
    select gen_random_uuid(), coalesce(max(number), 0) + 1, missed, cutoff_start, cutoff_end, p_staff.id, p_staff.name, missed, 'closed'
      from public.shifts
    returning id into opened;
    changed := array_append(changed, opened);
  end loop;

  if p_at >= start_at and p_at < end_at
     and not exists (select 1 from public.shifts where source = 'pos' and
       (status = 'open' or auto_window = local_day or (opened_at < end_at and closed_at >= start_at))) then
    insert into public.shifts(id, number, business_date, opened_at, opened_by, cashier_name, auto_window)
    select gen_random_uuid(), coalesce(max(number), 0) + 1, local_day, start_at, p_staff.id, p_staff.name, local_day
      from public.shifts
    returning id into opened;
    changed := array_append(changed, opened);
  end if;
  return coalesce((select jsonb_agg(to_jsonb(s) order by s.opened_at) from public.shifts s
    where s.id = any(changed) or (s.source = 'pos' and s.status = 'open')), '[]'::jsonb);
end $$;
revoke all on function public._roll_operational_shift(public.staff, timestamptz) from public, anon, authenticated;

-- Checkout chooses the drawer that held the tender at paidAt, including offline delivery.
create or replace function public._upsert_order(p jsonb, p_staff public.staff, p_source text, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := (p->>'id')::uuid;
  cur public.orders;
  v_paid boolean := coalesce(p->>'paymentStatus' = 'paid', false);
  origin public.shifts;
  drawer_id uuid;
  requested_shift uuid;
  v_created_at timestamptz;
  tender_at timestamptz;
  enforce_schedule boolean := p->'_backupRestore' is distinct from 'true'::jsonb;
  res jsonb;
begin
  perform pg_advisory_xact_lock(hashtextextended('cf:order:' || v_id, 0));
  select * into cur from public.orders where id = v_id for update;
  if p->'_backupRestore' = 'true'::jsonb then
    if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
    if cur.id is not null then
      return jsonb_build_object('id', v_id, 'skipped', 'exists');
    end if;
  end if;

  if not p_legacy and cur.id is not null then
    if cur.status = 'cancelled' then
      return jsonb_build_object('id', v_id, 'ignored', 'cancelled', 'status', cur.status);
    end if;
    if cur.payment_status = 'paid' then
      if v_paid and cur.reopened_at is not null and cur.reopen_paid_amount > 0 and cur.reopen_paid_method is not null
         and p->>'paymentMethod' is distinct from cur.reopen_paid_method then
        raise exception 'reopen_tender_mismatch' using errcode = '22023';
      end if;
      return jsonb_build_object('id', v_id, 'ignored', case when v_paid then 'already_paid' else 'paid' end, 'status', cur.status);
    end if;
    if cur.reopened_at is not null and nullif(p->>'reopenedAt', '')::timestamptz is distinct from cur.reopened_at then
      return jsonb_build_object('id', v_id, 'ignored', case when v_paid then 'stale_payment' else 'stale_draft' end, 'status', cur.status);
    end if;
    if cur.reopened_at is not null and cur.shift_id is not null then
      p := p || jsonb_build_object('shiftId', cur.shift_id);
    end if;
  end if;

  if v_paid and not p_legacy then
    requested_shift := nullif(p->>'shiftId', '')::uuid;
    v_created_at := coalesce(cur.created_at, nullif(p->>'createdAt', '')::timestamptz, now());
    tender_at := coalesce(nullif(p->>'paidAt', '')::timestamptz,
      case when p->'_backupRestore' = 'true'::jsonb then v_created_at else clock_timestamp() end);

    -- Prefer the stored creation drawer. Older tills may omit it, or send their current shift instead.
    select s.* into origin from public.shifts s
      where s.source <> 'legacy_rescue' and (s.source = 'dev_test') = p_staff.is_test
        and (s.id = cur.shift_id or (s.opened_at <= v_created_at and v_created_at < public._tender_cutoff(s, enforce_schedule))
             or s.id = requested_shift)
      order by (s.id = cur.shift_id) desc nulls last,
        (s.opened_at <= v_created_at and v_created_at < public._tender_cutoff(s, enforce_schedule)) desc,
        (s.id = requested_shift) desc nulls last, s.opened_at desc, s.id
      limit 1 for no key update;
    if origin.id is not null and tender_at < public._tender_cutoff(origin, enforce_schedule) and (
        tender_at >= origin.opened_at
        -- Existing tills can timestamp a payment before its order. Keep its explicitly open drawer.
        or (origin.status = 'open' and origin.id in (cur.shift_id, requested_shift)
            and origin.opened_at <= v_created_at and tender_at < v_created_at)) then
      drawer_id := origin.id;
    elsif origin.id is not null and cur.reopened_at is not null and cur.reopen_paid_amount > 0 then
      return jsonb_build_object('id', v_id, 'ignored', 'reopen_shift_closed', 'status', cur.status);
    else
      select s.id into drawer_id from public.shifts s
        where s.source <> 'legacy_rescue' and (s.source = 'dev_test') = p_staff.is_test
          and s.opened_at <= tender_at and tender_at < public._tender_cutoff(s, enforce_schedule)
        order by (s.id = requested_shift) desc nulls last, s.opened_at desc, s.id
        limit 1 for no key update;
      -- A till can send its first receipt without a shift ID. Recognize the gap
      -- after a scheduled drawer, even if the scheduler already closed it.
      if drawer_id is null and origin.id is null and enforce_schedule and not p_staff.is_test then
        select s.* into origin from public.shifts s
        where s.source = 'pos' and public._planned_drawer_close(s.opened_at) <= tender_at
          and tender_at < ((public._business_date(s.opened_at) + 1 + time '06:00') at time zone 'Asia/Samarkand')
        order by s.opened_at desc, s.id limit 1 for no key update;
      end if;
      if drawer_id is null and origin.id is not null then
        -- pos_apply_mutation persists this evidence even for a first-arriving offline receipt.
        return jsonb_build_object('id', v_id, 'ignored', 'payment_shift_closed', 'status', cur.status,
          'order_shift_id', origin.id, 'paid_at', tender_at, 'amount', p->'total', 'method', p->>'paymentMethod');
      end if;
    end if;
    p := p || jsonb_build_object('paidAt', tender_at, 'shiftId', drawer_id);
  end if;

  res := public._upsert_order_before_backup(p - '_backupRestore', p_staff, p_source, p_legacy);
  if v_paid and not (res ? 'ignored' or res ? 'skipped') then
    if origin.id is not null and drawer_id <> origin.id then
      insert into public.order_events(order_id, type, payload, staff_id)
      values (v_id, 'payment_shift_changed', jsonb_build_object('order_shift_id', origin.id,
        'payment_shift_id', drawer_id, 'paid_at', tender_at, 'amount', p->'total', 'method', p->>'paymentMethod'), p_staff.id);
    end if;
    -- A receipt accepted after closing may belong to that drawer. Refresh the stored summary after
    -- the order and its lines have both been written.
    update public.shifts s set z_snapshot = public._shift_summary(s.id) || jsonb_build_object(
      'opening_cash_verified', s.auto_window is null or s.opening_cash_confirmed_at is not null),
      updated_at = clock_timestamp(), version = s.version + 1
    from public.orders o
    where o.id = v_id and s.status = 'closed' and s.source <> 'legacy_rescue'
      and (o.source = 'dev_test') = (s.source = 'dev_test')
      and (o.shift_id = s.id or (o.shift_id is null and public._drawer_activity_at(o, s.source) >= s.opened_at and public._drawer_activity_at(o, s.source) < s.closed_at));
  end if;
  return res;
end $$;
revoke all on function public._upsert_order(jsonb, public.staff, text, boolean) from public, anon, authenticated;
