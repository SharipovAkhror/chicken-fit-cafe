-- A losing offline drawer is evidence of the till's opening float, never a second ledger.
create table if not exists public.shift_aliases (
  id uuid primary key,
  canonical_shift_id uuid not null references public.shifts(id),
  source text not null check (source in ('pos', 'dev_test')),
  opened_at timestamptz not null,
  initial_cash integer not null check (initial_cash >= 0),
  device_id text,
  staff_id uuid not null references public.staff(id),
  has_close_attempt boolean not null default false,
  check (id <> canonical_shift_id)
);
alter table public.shift_aliases enable row level security;
revoke all on public.shift_aliases from public, anon, authenticated;

do $$ begin
  if to_regprocedure('public._upsert_shift_before_arbitration(jsonb,public.staff,boolean)') is null then
    alter function public._upsert_shift(jsonb,public.staff,boolean) rename to _upsert_shift_before_arbitration;
  end if;
end $$;
revoke all on function public._upsert_shift_before_arbitration(jsonb,public.staff,boolean) from public, anon, authenticated, service_role;

create or replace function public._upsert_shift(p jsonb, p_staff public.staff, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  requested uuid := (p->>'id')::uuid;
  scope text := case when p_staff.is_test then 'dev_test' else 'pos' end;
  opened timestamptz := coalesce((p->>'openedAt')::timestamptz, now());
  winner uuid;
  alias public.shift_aliases;
  restoring boolean := p_legacy or coalesce(p->'_backupRestore' = 'true'::jsonb, false);
begin
  -- The scheduler uses this same transaction lock before choosing its drawer.
  perform pg_advisory_xact_lock(413328501);
  select * into alias from public.shift_aliases where id = requested;
  if found then
    if alias.source <> scope then raise exception 'forbidden outside shift scope' using errcode = '42501'; end if;
    if restoring then return jsonb_build_object('id', requested, 'skipped', 'exists'); end if;
    if p->>'status' = 'closed' then
      update public.shift_aliases set has_close_attempt = true where id = requested and not has_close_attempt;
      -- The mutation journal keeps each distinct close, including its original count and notes.
      return jsonb_build_object('id', requested, 'ignored', 'shift_alias_close', 'canonical_shift_id', alias.canonical_shift_id,
        'counted_cash', (p->>'countedCash')::integer, 'requested_closed_at', (p->>'closedAt')::timestamptz,
        'notes', p->>'notes', 'device_id', p->>'deviceId');
    end if;
  elsif not restoring and coalesce(p->>'status', 'open') = 'open'
      and not exists (select 1 from public.shifts where id = requested) then
    -- Half-open intervals allow the next drawer to start exactly at a manual or scheduled close.
    select s.id into winner from public.shifts s
      where s.source = scope and opened < public._tender_cutoff(s, true)
        and (scope = 'dev_test' or s.opened_at < public._planned_drawer_close(opened))
      order by (s.opened_at <= opened) desc, abs(extract(epoch from (s.opened_at - opened))), s.id limit 1;
    if found then
      insert into public.shift_aliases(id, canonical_shift_id, source, opened_at, initial_cash, device_id, staff_id)
      values (requested, winner, scope, opened, coalesce((p->>'initialCash')::integer, 0), p->>'deviceId', p_staff.id)
      returning * into alias;
    end if;
  end if;
  if alias.id is not null then
    return jsonb_build_object('id', requested, 'ignored', 'shift_open_conflict', 'canonical_shift_id', alias.canonical_shift_id,
      'requested_opened_at', alias.opened_at, 'initial_cash', alias.initial_cash, 'device_id', alias.device_id);
  end if;
  return public._upsert_shift_before_arbitration(p, p_staff, p_legacy);
end $$;
revoke all on function public._upsert_shift(jsonb,public.staff,boolean) from public, anon, authenticated, service_role;

create or replace function public._upsert_order(p jsonb, p_staff public.staff, p_source text, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid := (p->>'id')::uuid;
  cur public.orders;
  v_paid boolean := coalesce(p->>'paymentStatus' = 'paid', false);
  origin public.shifts;
  alias public.shift_aliases;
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

  if not p_legacy and enforce_schedule and nullif(p->>'shiftId', '') is not null then
    select * into alias from public.shift_aliases where id = (p->>'shiftId')::uuid;
    if found then
      if (alias.source = 'dev_test') <> p_staff.is_test then raise exception 'forbidden outside shift scope' using errcode = '42501'; end if;
      p := p || jsonb_build_object('shiftId', alias.canonical_shift_id);
    end if;
  end if;

  if v_paid and not p_legacy then
    requested_shift := nullif(p->>'shiftId', '')::uuid;
    v_created_at := coalesce(cur.created_at, nullif(p->>'createdAt', '')::timestamptz, now());
    tender_at := coalesce(nullif(p->>'paidAt', '')::timestamptz,
      case when p->'_backupRestore' = 'true'::jsonb then v_created_at else clock_timestamp() end);

    -- A reverse-arriving open may predate the established drawer. Preserve the actual tender
    -- in the mutation result instead of invoking the normal explicit-drawer clock-skew allowance.
    if alias.id is not null and exists (select 1 from public.shifts s
        where s.id = alias.canonical_shift_id and tender_at < s.opened_at) then
      return jsonb_build_object('id', v_id, 'ignored', 'payment_shift_closed', 'status', cur.status,
        'requested_shift_id', alias.id, 'order_shift_id', alias.canonical_shift_id,
        'paid_at', tender_at, 'amount', p->'total', 'method', p->>'paymentMethod');
    end if;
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
          'requested_shift_id', coalesce(alias.id, requested_shift), 'order_shift_id', origin.id, 'paid_at', tender_at, 'amount', p->'total', 'method', p->>'paymentMethod');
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
  if alias.id is not null then
    res := res || jsonb_build_object('requested_shift_id', alias.id, 'canonical_shift_id', alias.canonical_shift_id);
  end if;
  return res;
end $$;
revoke all on function public._upsert_order(jsonb, public.staff, text, boolean) from public, anon, authenticated;

create or replace function public.pos_pull(p_token text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  since timestamptz := coalesce(p_since, '-infinity'::timestamptz);
  horizon date := public._business_date(now()) - 2;
begin
  return jsonb_build_object(
    'server_time', now(),
    'staff', jsonb_build_object('id', st.id, 'name', st.name, 'role', st.role),
    'orders', coalesce((select jsonb_agg(case when st.role = 'kitchen' then jsonb_build_object(
        'id', o.id, 'order_number', o.order_number, 'order_type', o.order_type,
        'table_id', o.table_id, 'table_number', o.table_number, 'status', o.status,
        'payment_status', o.payment_status, 'kitchen_sent_at', o.kitchen_sent_at,
        'created_at', o.created_at, 'updated_at', o.updated_at, 'source', o.source,
        'items', coalesce((select jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
          'id', i.item->'id', 'name', i.item->'name', 'qty', i.item->'qty', 'weightKg', i.item->'weightKg',
          'notes', i.item->'notes', 'garnishMix', i.item->'garnishMix', 'isKitchen', true)) order by i.position)
            from jsonb_array_elements(case when jsonb_typeof(o.items) = 'array' then o.items else '[]'::jsonb end)
              with ordinality as i(item, position)
           where o.status in ('sent', 'cooking', 'ready') and i.item->>'isKitchen' = 'true'), '[]'::jsonb))
        else to_jsonb(o) end order by o.created_at) from public.orders o
      where o.updated_at > since and (o.source = 'dev_test') = st.is_test
        and case when st.role = 'kitchen' then p_since is not null or o.status in ('sent', 'cooking', 'ready')
                 else p_since is not null or o.business_date >= horizon or public._business_date(o.paid_at) >= horizon
                      or (o.payment_status = 'unpaid' and o.status <> 'cancelled') end), '[]'::jsonb),
    -- Repeat the small ID-only mapping on incremental pulls too: a prior client may have
    -- advanced its cursor before it understood a conflict ACK.
    'shift_aliases', coalesce((select jsonb_agg(jsonb_build_object('id', a.id,
        'canonical_shift_id', a.canonical_shift_id, 'has_close_attempt', a.has_close_attempt) order by a.id)
      from public.shift_aliases a where st.role <> 'kitchen' and (a.source = 'dev_test') = st.is_test), '[]'::jsonb),
    'shifts', coalesce((select jsonb_agg(to_jsonb(s) order by s.opened_at) from public.shifts s
      where st.role <> 'kitchen' and s.updated_at > since and (s.source = 'dev_test') = st.is_test
        and (s.business_date >= horizon - 30 or s.status = 'open')), '[]'::jsonb),
    'menu', coalesce((select jsonb_agg(to_jsonb(m) order by m.sort_order) from public.menu_items m
      where st.role <> 'kitchen' and m.updated_at > since), '[]'::jsonb),
    'categories', coalesce((select jsonb_agg(to_jsonb(c) order by c.sort_order) from public.categories c
      where st.role <> 'kitchen' and c.updated_at > since), '[]'::jsonb),
    'tables', coalesce((select jsonb_agg(to_jsonb(t) order by t.sort_order) from public.dining_tables t where t.is_active), '[]'::jsonb)
  );
end $$;
