-- Compare the offline count with cash movements accepted while the drawer row was locked.
create or replace function public._upsert_shift_before_arbitration(p jsonb, p_staff public.staff, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := (p->>'id')::uuid;
  v_counted_cash integer;
  v_closed_at timestamptz;
  v_payment_count bigint;
  v_last_paid_at timestamptz;
  v_refund_count bigint;
  v_last_refund_at timestamptz;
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
    -- Checkout and refund both lock this row before writing. Read cash movements after acquiring it.
    select * into cur from public.shifts where id = v_id for update;
    if cur.source in ('pos', 'dev_test') and (cur.source = 'dev_test') = p_staff.is_test then
      if cur.status = 'open' then
        v_closed_at := (p->>'closedAt')::timestamptz;
        with cash_movements as (
          select o.id, o.paid_at as occurred_at, false as refund from public.orders o
          where o.shift_id = v_id and o.source = cur.source
            and o.payment_status = 'paid' and o.payment_method = 'cash'
          union all
          -- Reopen clears paid_at and records the original tender in the order audit.
          select o.id, (e.payload->>'paid_at')::timestamptz, false
          from public.orders o join public.order_events e on e.order_id = o.id
          where o.shift_id = v_id and o.source = cur.source
            and o.reopened_at is not null and e.type = 'reopened' and e.payload->>'method' = 'cash'
          union all
          -- The confirmation RPC stamps updated_at with clock_timestamp() after obtaining the
          -- receiving drawer lock. Audit events of older refunds use transaction-start time.
          select o.id, o.updated_at, true from public.orders o
          where o.reopen_refund_shift_id = v_id and (o.source = 'dev_test') = (cur.source = 'dev_test')
            and o.reopen_paid_method = 'cash'
        )
        select count(distinct id) filter (where not refund), max(occurred_at) filter (where not refund),
               count(*) filter (where refund), max(occurred_at) filter (where refund)
          into v_payment_count, v_last_paid_at, v_refund_count, v_last_refund_at
        from cash_movements where occurred_at >= v_closed_at;
        if v_payment_count > 0 or v_refund_count > 0 then
          return jsonb_build_object('id', v_id, 'ignored', 'shift_close_before_payment',
            'payment_count', v_payment_count, 'last_paid_at', v_last_paid_at,
            'requested_closed_at', v_closed_at, 'counted_cash', v_counted_cash)
            || case when v_refund_count > 0
               then jsonb_build_object('refund_count', v_refund_count, 'last_refund_at', v_last_refund_at)
               else '{}'::jsonb end;
        end if;
      elsif cur.status = 'closed' then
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
  end if;
  return public._upsert_shift_before_backup(p - '_backupRestore', p_staff, p_legacy);
end $$;
revoke all on function public._upsert_shift_before_arbitration(jsonb, public.staff, boolean) from public, anon, authenticated, service_role;
