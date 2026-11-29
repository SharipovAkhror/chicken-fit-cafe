-- Reopening changes the receipt balance. The original tender stays in the drawer until settlement or refund.
alter table public.orders add column if not exists reopen_refund_shift_id uuid references public.shifts(id);
create index if not exists idx_orders_reopen_refund_shift on public.orders(reopen_refund_shift_id)
  where reopen_refund_shift_id is not null;

create or replace function public._shift_summary(p_shift uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  with s as (select * from public.shifts where id = p_shift),
  o as (
    select o.* from public.orders o, s
     where (o.source = 'dev_test') = (s.source = 'dev_test')
       and (o.shift_id = s.id
            or (o.shift_id is null and o.created_at >= s.opened_at and o.created_at < coalesce(s.closed_at, now())))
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

-- Read and lock the shift in the same transaction as the reopen. Receipts received without a shift ID
-- can still be reopened when their order time belongs to the current shift.
create or replace function public.pos_reopen_order(p_token text, p_order_id uuid, p_reason text default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  cur public.orders;
  drawer_id uuid;
  v_reason text := coalesce(nullif(left(btrim(coalesce(p_reason, '')), 200), ''), 'Без причины');
  res public.orders;
begin
  if st.role not in ('admin', 'cashier') then return jsonb_build_object('error', 'forbidden'); end if;
  select * into cur from public.orders where id = p_order_id for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if (cur.source = 'dev_test') <> st.is_test then return jsonb_build_object('error', 'forbidden'); end if;
  if cur.payment_status <> 'paid' or cur.status = 'cancelled' then return jsonb_build_object('error', 'not_paid'); end if;

  select s.id into drawer_id from public.shifts s
    where s.status = 'open' and (s.source = 'dev_test') = st.is_test
      and (s.id = cur.shift_id or (cur.shift_id is null and s.opened_at <= cur.created_at))
    order by s.opened_at desc, s.id
    limit 1 for no key update;
  if not found then return jsonb_build_object('error', 'shift_closed'); end if;

  update public.orders set payment_status = 'unpaid', paid_at = null, payment_method = null, cash_received = null, change_amount = null,
    status = 'open', precheck_at = null, reopened_at = clock_timestamp(),
    reopen_paid_amount = cur.total_amount, reopen_paid_method = cur.payment_method,
    shift_id = drawer_id, version = version + 1, updated_at = clock_timestamp()
  where id = cur.id returning * into res;
  insert into public.order_events(order_id, type, payload, staff_id)
  values (cur.id, 'reopened', jsonb_strip_nulls(jsonb_build_object('reason', v_reason, 'amount', cur.total_amount, 'method', cur.payment_method,
    'paid_at', cur.paid_at)), st.id);
  return jsonb_build_object('order', to_jsonb(res));
end $$;

do $$
begin
  if to_regprocedure('public._cancel_order_before_refunds(jsonb,public.staff)') is null then
    alter function public._cancel_order(jsonb, public.staff) rename to _cancel_order_before_refunds;
  end if;
end $$;

create or replace function public._cancel_order(p jsonb, p_staff public.staff)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  cur public.orders;
begin
  if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into cur from public.orders where id = (p->>'id')::uuid for update;
  if found and (cur.source = 'dev_test') <> p_staff.is_test then raise exception 'forbidden' using errcode = '42501'; end if;
  if cur.status <> 'cancelled' and cur.reopened_at is not null and cur.payment_status = 'unpaid' then
    if nullif(p->>'reopenedAt', '')::timestamptz is distinct from cur.reopened_at then
      return jsonb_build_object('id', cur.id, 'ignored', 'stale_cancel');
    end if;
    if cur.reopen_paid_amount > 0 and cur.reopen_paid_method is not null then
      return jsonb_build_object('id', cur.id, 'ignored', 'refund_required');
    end if;
  end if;
  return public._cancel_order_before_refunds(p, p_staff);
end $$;
revoke all on function public._cancel_order(jsonb, public.staff) from public, anon, authenticated;
revoke all on function public._cancel_order_before_refunds(jsonb, public.staff) from public, anon, authenticated;

-- Confirmation records a refund performed by the cashier. No transfer is initiated by the application.
create or replace function public.pos_refund_reopened_order(p_token text, p_order_id uuid, p_reopened_at timestamptz, p_reason text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  cur public.orders;
  drawer_id uuid;
begin
  if st.role not in ('admin', 'cashier') then return jsonb_build_object('error', 'forbidden'); end if;
  select * into cur from public.orders where id = p_order_id for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if (cur.source = 'dev_test') <> st.is_test then return jsonb_build_object('error', 'forbidden'); end if;
  if p_reopened_at is null or cur.reopened_at is distinct from p_reopened_at or cur.payment_status <> 'unpaid'
     or coalesce(cur.reopen_paid_amount, 0) <= 0 or cur.reopen_paid_method is null then
    return jsonb_build_object('error', 'receipt_changed');
  end if;
  if cur.reopen_refund_shift_id is not null then return jsonb_build_object('order', to_jsonb(cur)); end if;
  if cur.status = 'cancelled' then return jsonb_build_object('error', 'receipt_changed'); end if;
  select s.id into drawer_id from public.shifts s
    where s.status = 'open' and (s.source = 'dev_test') = st.is_test and s.source <> 'legacy_rescue'
    order by (s.id = cur.shift_id) desc nulls last, s.opened_at desc, s.id
    limit 1 for no key update;
  if not found then return jsonb_build_object('error', 'shift_closed'); end if;

  perform public._cancel_order_before_refunds(jsonb_build_object('id', cur.id, 'reason', p_reason), st);
  update public.orders set reopen_refund_shift_id = drawer_id, updated_at = clock_timestamp()
    where id = cur.id returning * into cur;
  insert into public.order_events(order_id, type, payload, staff_id)
  values (cur.id, 'refund_confirmed', jsonb_build_object('amount', cur.reopen_paid_amount,
    'method', cur.reopen_paid_method, 'shift_id', drawer_id), st.id);
  return jsonb_build_object('order', to_jsonb(cur));
end $$;
revoke all on function public.pos_refund_reopened_order(text, uuid, timestamptz, text) from public;
grant execute on function public.pos_refund_reopened_order(text, uuid, timestamptz, text) to anon, authenticated;

create or replace function public._upsert_order(p jsonb, p_staff public.staff, p_source text, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := (p->>'id')::uuid;
  cur public.orders;
  v_paid boolean := coalesce(p->>'paymentStatus' = 'paid', false);
  drawer_id uuid;
  v_created_at timestamptz;
  v_closed_at timestamptz;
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
    select id into drawer_id from public.shifts where id = nullif(p->>'shiftId', '')::uuid;
    drawer_id := coalesce(drawer_id, cur.shift_id);
    v_created_at := coalesce(cur.created_at, nullif(p->>'createdAt', '')::timestamptz, now());
    -- A shift close and a payment cannot both calculate a snapshot before the other commits.
    -- All receipt operations take their order lock first and the drawer lock second.
    select s.closed_at into v_closed_at from public.shifts s
      where (s.source = 'dev_test') = p_staff.is_test
        and (s.id = drawer_id or (drawer_id is null and s.opened_at <= v_created_at
          and (s.closed_at is null or v_created_at < s.closed_at)))
      order by s.opened_at desc, s.id limit 1 for no key update;
    if cur.reopened_at is not null and cur.reopen_paid_amount > 0 and v_closed_at is not null
       and coalesce(nullif(p->>'paidAt', '')::timestamptz, clock_timestamp()) >= v_closed_at then
      return jsonb_build_object('id', v_id, 'ignored', 'reopen_shift_closed', 'status', cur.status);
    end if;
  end if;

  res := public._upsert_order_before_backup(p - '_backupRestore', p_staff, p_source, p_legacy);
  if v_paid and not (res ? 'ignored' or res ? 'skipped') then
    -- A receipt accepted after closing may belong to that drawer. Refresh the stored summary after
    -- the order and its lines have both been written.
    update public.shifts s set z_snapshot = public._shift_summary(s.id) || jsonb_build_object(
      'opening_cash_verified', s.auto_window is null or s.opening_cash_confirmed_at is not null),
      updated_at = clock_timestamp(), version = s.version + 1
    from public.orders o
    where o.id = v_id and s.status = 'closed' and s.source <> 'legacy_rescue'
      and (o.source = 'dev_test') = (s.source = 'dev_test')
      and (o.shift_id = s.id or (o.shift_id is null and o.created_at >= s.opened_at and o.created_at < s.closed_at));
  end if;
  return res;
end $$;
revoke all on function public._upsert_order(jsonb, public.staff, text, boolean) from public, anon, authenticated;

create or replace function public._upsert_shift(p jsonb, p_staff public.staff, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := (p->>'id')::uuid;
  v_counted_cash integer;
  cur public.shifts;
begin
  perform pg_advisory_xact_lock(hashtextextended('cf:shift:' || v_id, 0));
  if p->'_backupRestore' = 'true'::jsonb then
    if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
    if exists (select 1 from public.shifts where id = v_id) then
      return jsonb_build_object('id', v_id, 'skipped', 'exists');
    end if;
  end if;
  if not p_legacy and p_staff.role in ('admin', 'cashier') and p->>'status' = 'closed' then
    v_counted_cash := (p->>'countedCash')::integer;
    select * into cur from public.shifts where id = v_id for update;
    if cur.status = 'closed' and cur.source in ('pos', 'dev_test') and (cur.source = 'dev_test') = p_staff.is_test then
      if cur.counted_cash is null and v_counted_cash between 0 and 500000000 then
        update public.shifts set counted_cash = v_counted_cash, notes = coalesce(left(p->>'notes', 300), notes),
          updated_at = clock_timestamp(), version = version + 1
        where id = v_id;
        return jsonb_build_object('id', v_id, 'reconciled', true);
      elsif v_counted_cash is not null and cur.counted_cash is distinct from v_counted_cash then
        return jsonb_build_object('id', v_id, 'ignored', 'shift_count_conflict');
      end if;
    end if;
  end if;
  return public._upsert_shift_before_backup(p - '_backupRestore', p_staff, p_legacy);
end $$;
revoke all on function public._upsert_shift(jsonb, public.staff, boolean) from public, anon, authenticated;
