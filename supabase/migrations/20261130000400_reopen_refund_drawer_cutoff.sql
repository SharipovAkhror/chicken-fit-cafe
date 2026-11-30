-- Reopen only while the original drawer is operational, even before the scheduler closes it.
create or replace function public.pos_reopen_order(p_token text, p_order_id uuid, p_reason text default null)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  cur public.orders;
  drawer public.shifts;
  drawer_at timestamptz;
  v_reason text := coalesce(nullif(left(btrim(coalesce(p_reason, '')), 200), ''), 'Без причины');
  res public.orders;
begin
  if st.role not in ('admin', 'cashier') then return jsonb_build_object('error', 'forbidden'); end if;
  select * into cur from public.orders where id = p_order_id for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if (cur.source = 'dev_test') <> st.is_test then return jsonb_build_object('error', 'forbidden'); end if;
  if cur.payment_status <> 'paid' or cur.status = 'cancelled' then return jsonb_build_object('error', 'not_paid'); end if;

  drawer_at := clock_timestamp();
  select s.* into drawer from public.shifts s
    where s.status = 'open' and (s.source = 'dev_test') = st.is_test
      and s.opened_at <= drawer_at and drawer_at < public._tender_cutoff(s, true)
      and (s.id = cur.shift_id or (cur.shift_id is null
        and s.opened_at <= public._drawer_activity_at(cur, s.source)
        and public._drawer_activity_at(cur, s.source) < public._tender_cutoff(s, true)))
    order by s.opened_at desc, s.id
    limit 1 for no key update;
  if not found then return jsonb_build_object('error', 'shift_closed'); end if;
  -- Waiting on the drawer lock can cross the scheduled boundary.
  drawer_at := clock_timestamp();
  if drawer_at < drawer.opened_at or drawer_at >= public._tender_cutoff(drawer, true) then
    return jsonb_build_object('error', 'shift_closed');
  end if;

  update public.orders set payment_status = 'unpaid', paid_at = null, payment_method = null, cash_received = null, change_amount = null,
    status = 'open', precheck_at = null, reopened_at = drawer_at,
    reopen_paid_amount = cur.total_amount, reopen_paid_method = cur.payment_method,
    shift_id = drawer.id, version = version + 1, updated_at = clock_timestamp()
  where id = cur.id returning * into res;
  insert into public.order_events(order_id, type, payload, staff_id)
  values (cur.id, 'reopened', jsonb_strip_nulls(jsonb_build_object('reason', v_reason, 'amount', cur.total_amount, 'method', cur.payment_method,
    'paid_at', cur.paid_at)), st.id);
  return jsonb_build_object('order', to_jsonb(res));
end $$;

-- A refund can be recorded in another active drawer when the original drawer has ended.
create or replace function public.pos_refund_reopened_order(p_token text, p_order_id uuid, p_reopened_at timestamptz, p_reason text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  cur public.orders;
  drawer public.shifts;
  drawer_at timestamptz;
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

  loop
    drawer_at := clock_timestamp();
    select s.* into drawer from public.shifts s
      where s.status = 'open' and (s.source = 'dev_test') = st.is_test and s.source <> 'legacy_rescue'
        and s.opened_at <= drawer_at and drawer_at < public._tender_cutoff(s, true)
      order by (s.id = cur.shift_id) desc nulls last, s.opened_at desc, s.id
      limit 1 for no key update;
    if not found then return jsonb_build_object('error', 'shift_closed'); end if;
    drawer_at := clock_timestamp();
    exit when drawer.opened_at <= drawer_at and drawer_at < public._tender_cutoff(drawer, true);
  end loop;

  perform public._cancel_order_before_refunds(jsonb_build_object('id', cur.id, 'reason', p_reason), st);
  update public.orders set reopen_refund_shift_id = drawer.id, updated_at = clock_timestamp()
    where id = cur.id returning * into cur;
  insert into public.order_events(order_id, type, payload, staff_id)
  values (cur.id, 'refund_confirmed', jsonb_build_object('amount', cur.reopen_paid_amount,
    'method', cur.reopen_paid_method, 'shift_id', drawer.id), st.id);
  return jsonb_build_object('order', to_jsonb(cur));
end $$;
