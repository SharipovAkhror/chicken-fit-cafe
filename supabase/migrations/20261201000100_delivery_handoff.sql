-- A delivery reaches the till only after explicit dispatch. Payment and kitchen status are independent.
create table if not exists public.delivery_handoffs (
  id uuid primary key references public.orders(id) on delete cascade,
  sent_at timestamptz not null,
  sent_staff_id uuid not null,
  sent_by text not null,
  sent_device_id text not null,
  accepted_at timestamptz,
  accepted_staff_id uuid,
  accepted_by text,
  accepted_device_id text
);
alter table public.delivery_handoffs enable row level security;
revoke all on table public.delivery_handoffs from public, anon, authenticated;
create index if not exists delivery_handoffs_pending
  on public.delivery_handoffs (sent_at, id) where accepted_at is null;
create index if not exists delivery_handoffs_sender
  on public.delivery_handoffs (sent_device_id, accepted_at desc);

-- The existing topic carries only an entity, an ID and an operation. Pull remains authoritative.
drop trigger if exists trg_broadcast_delivery_handoffs on public.delivery_handoffs;
create trigger trg_broadcast_delivery_handoffs
after insert or update on public.delivery_handoffs for each row execute function public._broadcast_change();

do $$
begin
  if to_regprocedure('public.pos_apply_mutation_before_delivery(text,uuid,text,jsonb)') is null then
    alter function public.pos_apply_mutation(text, uuid, text, jsonb) rename to pos_apply_mutation_before_delivery;
  end if;
  if to_regprocedure('public.pos_pull_before_delivery(text,timestamptz)') is null then
    alter function public.pos_pull(text, timestamptz) rename to pos_pull_before_delivery;
  end if;
end $$;

create or replace function public.pos_apply_mutation(p_token text, p_mutation_id uuid, p_kind text, p_payload jsonb)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff;
  device text;
  delivery public.orders;
  response jsonb;
begin
  if p_kind is distinct from 'order.upsert'
     or p_payload->'deliveryHandoff' is distinct from 'true'::jsonb
     or p_payload->'_backupRestore' = 'true'::jsonb then
    return public.pos_apply_mutation_before_delivery(p_token, p_mutation_id, p_kind, p_payload);
  end if;

  st := public._session_staff(p_token);
  device := nullif(current_setting('pos.device_id', true), '');
  if st.role not in ('admin', 'cashier') or device is null then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  -- Keep the existing order and mutation locks, validation and duplicate results.
  response := public.pos_apply_mutation_before_delivery(p_token, p_mutation_id, p_kind, p_payload - 'deliveryHandoff');
  if response->>'duplicate' = 'true' or response->'result' ?| array['ignored', 'skipped'] then
    return response;
  end if;

  select o.* into delivery from public.orders o
   where o.id = (p_payload->>'id')::uuid and (o.source = 'dev_test') = st.is_test;
  if not found or delivery.order_type <> 'delivery' or delivery.status = 'cancelled'
     or jsonb_array_length(delivery.items) = 0 or coalesce(delivery.delivery_address, '') !~ '[^[:space:]]'
     or length(regexp_replace(coalesce(delivery.customer_phone, ''), '[^0-9]', '', 'g')) not between 7 and 15 then
    raise exception 'invalid_delivery_handoff' using errcode = '22023';
  end if;
  insert into public.delivery_handoffs (id, sent_at, sent_staff_id, sent_by, sent_device_id)
  values (delivery.id, clock_timestamp(), st.id, st.name, device)
  on conflict (id) do nothing;
  return response;
end $$;

revoke all on function public.pos_apply_mutation_before_delivery(text, uuid, text, jsonb) from public, anon, authenticated, service_role;
revoke all on function public.pos_apply_mutation(text, uuid, text, jsonb) from public;
grant execute on function public.pos_apply_mutation(text, uuid, text, jsonb) to anon, authenticated;

create or replace function public.pos_pull(p_token text, p_since timestamptz)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  device text := nullif(current_setting('pos.device_id', true), '');
  feed jsonb := public.pos_pull_before_delivery(p_token, p_since);
  tickets jsonb;
  actionable jsonb;
begin
  if st.role not in ('admin', 'cashier') or device is null then
    return feed || jsonb_build_object('delivery_handoffs', '[]'::jsonb);
  end if;

  -- A still-pending ticket survives a missed signal, an advanced cursor and the order history horizon.
  select coalesce(jsonb_agg(jsonb_build_object(
    'order_id', o.id, 'number', o.order_number, 'sent_at', h.sent_at, 'sent_by', h.sent_by,
    'sent_from_here', h.sent_device_id = device, 'accepted_at', h.accepted_at, 'accepted_by', h.accepted_by,
    'cancelled', o.status = 'cancelled', 'order_version', o.version, 'total', o.total_amount
  ) order by h.sent_at, o.id), '[]'::jsonb)
    into tickets
    from public.delivery_handoffs h join public.orders o using (id)
   where (o.source = 'dev_test') = st.is_test and o.order_type = 'delivery'
     and ((h.accepted_at is null and o.status <> 'cancelled')
       or (h.sent_device_id = device and (
         h.accepted_at >= now() - interval '3 days'
         or (o.status = 'cancelled' and o.updated_at >= now() - interval '3 days')
       )));

  select coalesce(jsonb_agg(to_jsonb(o) order by o.created_at, o.id), '[]'::jsonb)
    into actionable
    from jsonb_array_elements(tickets) ticket
    join public.orders o on o.id = (ticket->>'order_id')::uuid
   where ticket->>'accepted_at' is null and ticket->>'cancelled' = 'false'
     and not exists (select 1 from jsonb_array_elements(feed->'orders') seen where seen->>'id' = o.id::text);
  return feed || jsonb_build_object('delivery_handoffs', tickets, 'orders', (feed->'orders') || actionable);
end $$;

revoke all on function public.pos_pull_before_delivery(text, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.pos_pull(text, timestamptz) from public;
grant execute on function public.pos_pull(text, timestamptz) to anon, authenticated;

create or replace function public.pos_delivery_accept(p_token text, p_order_id uuid, p_order_version integer)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  device text := nullif(current_setting('pos.device_id', true), '');
  delivery public.orders;
  handoff public.delivery_handoffs;
begin
  if st.role not in ('admin', 'cashier') or device is null then
    return jsonb_build_object('error', 'not_found');
  end if;
  -- Order first, then handoff. Dispatch acquires them in the same order.
  select o.* into delivery from public.orders o
   where o.id = p_order_id and o.order_type = 'delivery' and (o.source = 'dev_test') = st.is_test for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  select * into handoff from public.delivery_handoffs where id = p_order_id for update;
  if not found then return jsonb_build_object('error', 'not_found'); end if;
  if handoff.sent_device_id = device then return jsonb_build_object('error', 'same_device'); end if;

  if handoff.accepted_at is null then
    if delivery.status = 'cancelled' then return jsonb_build_object('error', 'cancelled'); end if;
    if delivery.version is distinct from p_order_version then return jsonb_build_object('error', 'changed'); end if;
    update public.delivery_handoffs
       set accepted_at = clock_timestamp(), accepted_staff_id = st.id, accepted_by = st.name, accepted_device_id = device
     where id = p_order_id returning * into handoff;
  end if;
  return jsonb_build_object('accepted_at', handoff.accepted_at, 'accepted_by', handoff.accepted_by);
end $$;

revoke all on function public.pos_delivery_accept(text, uuid, integer) from public;
grant execute on function public.pos_delivery_accept(text, uuid, integer) to anon, authenticated;
