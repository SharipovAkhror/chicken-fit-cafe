-- Preserve live rows when a stale device snapshot or JSON backup is restored.
do $$
begin
  if to_regprocedure('public._upsert_menu_item_before_backup(jsonb,public.staff,text)') is null then
    alter function public._upsert_menu_item(jsonb, public.staff, text) rename to _upsert_menu_item_before_backup;
  end if;
  if to_regprocedure('public._upsert_order_before_backup(jsonb,public.staff,text,boolean)') is null then
    alter function public._upsert_order(jsonb, public.staff, text, boolean) rename to _upsert_order_before_backup;
  end if;
  if to_regprocedure('public._upsert_shift_before_backup(jsonb,public.staff,boolean)') is null then
    alter function public._upsert_shift(jsonb, public.staff, boolean) rename to _upsert_shift_before_backup;
  end if;
end $$;

create or replace function public._upsert_menu_item(p jsonb, p_staff public.staff, p_source text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id text := p->>'id';
  v_restore boolean := p_source = 'legacy_rescue' or p->'_backupRestore' = 'true'::jsonb;
begin
  if p = jsonb_build_object('id', v_id, 'needsReview', true, 'available', false) then
    return jsonb_build_object('id', v_id, 'skipped', 'obsolete_reconciliation');
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cf:menu:' || v_id, 0));
  if v_restore then
    if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
    if exists (select 1 from public.menu_items where id = v_id)
       or nullif(btrim(p->>'nameRu'), '') is null or p->'isDeleted' = 'true'::jsonb then
      return jsonb_build_object('id', v_id, 'skipped', 'existing_or_incomplete');
    end if;
    p := (p - '_backupRestore') || jsonb_build_object('available', false, 'needsReview', true);
  end if;
  return public._upsert_menu_item_before_backup(p, p_staff, p_source);
end $$;

create or replace function public._upsert_order(p jsonb, p_staff public.staff, p_source text, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_id uuid := (p->>'id')::uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('cf:order:' || v_id, 0));
  if p->'_backupRestore' = 'true'::jsonb then
    if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
    if exists (select 1 from public.orders where id = v_id) then
      return jsonb_build_object('id', v_id, 'skipped', 'exists');
    end if;
  end if;
  return public._upsert_order_before_backup(p - '_backupRestore', p_staff, p_source, p_legacy);
end $$;

create or replace function public._upsert_shift(p jsonb, p_staff public.staff, p_legacy boolean)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare v_id uuid := (p->>'id')::uuid;
begin
  perform pg_advisory_xact_lock(hashtextextended('cf:shift:' || v_id, 0));
  if p->'_backupRestore' = 'true'::jsonb then
    if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
    if exists (select 1 from public.shifts where id = v_id) then
      return jsonb_build_object('id', v_id, 'skipped', 'exists');
    end if;
  end if;
  -- Manual counting may arrive after the operational window already closed.
  if not p_legacy and p_staff.role in ('admin','cashier') and p->>'status' = 'closed'
      and (p->>'countedCash')::integer between 0 and 500000000 then
    update public.shifts set counted_cash = (p->>'countedCash')::integer,
      notes = coalesce(left(p->>'notes', 300), notes), updated_at = clock_timestamp(), version = version + 1
    where id = v_id and status = 'closed' and counted_cash is null
      and source in ('pos','dev_test') and (source = 'dev_test') = p_staff.is_test;
    if found then return jsonb_build_object('id', v_id, 'reconciled', true); end if;
  end if;
  return public._upsert_shift_before_backup(p - '_backupRestore', p_staff, p_legacy);
end $$;

revoke all on function public._upsert_menu_item(jsonb, public.staff, text) from public, anon, authenticated;
revoke all on function public._upsert_order(jsonb, public.staff, text, boolean) from public, anon, authenticated;
revoke all on function public._upsert_shift(jsonb, public.staff, boolean) from public, anon, authenticated;
revoke all on function public._upsert_menu_item_before_backup(jsonb, public.staff, text) from public, anon, authenticated;
revoke all on function public._upsert_order_before_backup(jsonb, public.staff, text, boolean) from public, anon, authenticated;
revoke all on function public._upsert_shift_before_backup(jsonb, public.staff, boolean) from public, anon, authenticated;
