-- Keep the source receipt and the receiving cart in the same transaction.
do $$
begin
  if to_regprocedure('public.pos_apply_mutation_before_merge(text,uuid,text,jsonb)') is null then
    alter function public.pos_apply_mutation(text, uuid, text, jsonb) rename to pos_apply_mutation_before_merge;
  end if;
end $$;

create or replace function public.pos_apply_mutation(p_token text, p_mutation_id uuid, p_kind text, p_payload jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff;
  target_id uuid;
  source_id uuid;
  target_order public.orders;
  source_order public.orders;
  res jsonb;
begin
  if p_kind is distinct from 'order.merge' then
    return public.pos_apply_mutation_before_merge(p_token, p_mutation_id, p_kind, p_payload);
  end if;
  st := public._session_staff(p_token);
  if st.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;

  perform pg_advisory_xact_lock(hashtextextended(p_mutation_id::text, 2601130));
  select result into res from public.applied_mutations where mutation_id = p_mutation_id;
  if found then return jsonb_build_object('duplicate', true, 'result', res); end if;

  target_id := (p_payload->>'id')::uuid;
  source_id := (p_payload->>'sourceId')::uuid;
  if target_id is null or source_id is null or target_id = source_id then
    raise exception 'invalid_merge_orders' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(least(source_id, target_id)::text, 2601129));
  perform pg_advisory_xact_lock(hashtextextended(greatest(source_id, target_id)::text, 2601129));
  select * into target_order from public.orders where id = target_id for update;
  select * into source_order from public.orders where id = source_id for update;

  if target_order.id is null or source_order.id is null
     or (target_order.source = 'dev_test') <> st.is_test or (source_order.source = 'dev_test') <> st.is_test
     or target_order.status = 'cancelled' or source_order.status = 'cancelled'
     or target_order.payment_status <> 'unpaid' or source_order.payment_status <> 'unpaid'
     or target_order.reopened_at is not null or source_order.reopened_at is not null
     or p_payload->>'paymentStatus' is distinct from 'unpaid' or p_payload->>'status' = 'cancelled'
     or target_order.items is distinct from p_payload->'targetItems' or source_order.items is distinct from p_payload->'sourceItems'
     or target_order.total_amount is distinct from (p_payload->>'targetTotal')::integer
     or source_order.total_amount is distinct from (p_payload->>'sourceTotal')::integer
     or coalesce(target_order.table_id, target_order.table_number) is distinct from p_payload->>'targetTableId'
     or coalesce(source_order.table_id, source_order.table_number) is distinct from p_payload->>'sourceTableId' then
    res := jsonb_build_object('id', target_id, 'ignored', 'merge_conflict');
  else
    res := public._upsert_order(p_payload, st, target_order.source, false);
    if not (res ? 'ignored' or res ? 'skipped') then
      perform public._cancel_order(jsonb_build_object(
        'id', source_id, 'reason', p_payload->>'reason', 'mergedInto', target_id
      ), st);
    end if;
  end if;

  insert into public.applied_mutations(mutation_id, kind, staff_id, result)
  values (p_mutation_id, p_kind, st.id, res);
  return jsonb_build_object('duplicate', false, 'result', res);
end $$;

revoke all on function public.pos_apply_mutation_before_merge(text, uuid, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.pos_apply_mutation(text, uuid, text, jsonb) from public;
grant execute on function public.pos_apply_mutation(text, uuid, text, jsonb) to anon, authenticated;
