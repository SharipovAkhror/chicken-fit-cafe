-- One receipt has one accepted payment until it is explicitly reopened.
create or replace function public._upsert_order(p jsonb, p_staff public.staff, p_source text, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := (p->>'id')::uuid;
  cur public.orders;
  v_paid boolean := coalesce(p->>'paymentStatus' = 'paid', false);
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
  end if;
  return public._upsert_order_before_backup(p - '_backupRestore', p_staff, p_source, p_legacy);
end $$;

revoke all on function public._upsert_order(jsonb, public.staff, text, boolean) from public, anon, authenticated;
