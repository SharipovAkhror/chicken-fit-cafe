alter table public.shifts add column if not exists auto_window date;
alter table public.shifts add column if not exists opening_cash_confirmed_at timestamptz;
create unique index if not exists shifts_auto_window_unique on public.shifts(auto_window) where auto_window is not null;
create table if not exists public.operational_shift_config (
  singleton boolean primary key check (singleton),
  active_from date not null
);
insert into public.operational_shift_config values (true, public._business_date(now())) on conflict do nothing;
alter table public.operational_shift_config enable row level security;
revoke all on public.operational_shift_config from public, anon, authenticated;

-- The drawer report snapshot must read the final row, including the counted amount.
create or replace function public._snapshot_closed_shift()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.status = 'closed' and new.source <> 'legacy_rescue' then
    update public.shifts set z_snapshot = public._shift_summary(new.id) || jsonb_build_object(
      'opening_cash_verified', new.auto_window is null or new.opening_cash_confirmed_at is not null)
    where id = new.id;
  end if;
  return null;
end $$;
revoke all on function public._snapshot_closed_shift() from public, anon, authenticated;
drop trigger if exists snapshot_closed_shift on public.shifts;
create trigger snapshot_closed_shift after insert or update of status, initial_cash, counted_cash on public.shifts
for each row execute function public._snapshot_closed_shift();

create or replace function public.report_shift(p_token text, p_shift_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  s public.shifts;
begin
  if st.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
  select * into s from public.shifts where id = p_shift_id and (source = 'dev_test') = st.is_test;
  if not found then raise exception 'shift_not_found' using errcode = '22023'; end if;
  return public._shift_summary(s.id) || jsonb_build_object(
    'opening_cash_verified', s.auto_window is null or s.opening_cash_confirmed_at is not null);
end $$;

create or replace function public._roll_operational_shift(p_staff public.staff, p_at timestamptz)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  local_day date := public._business_date(p_at);
  start_at timestamptz := (local_day + time '17:00') at time zone 'Asia/Samarkand';
  end_at timestamptz := (local_day + time '23:00') at time zone 'Asia/Samarkand';
  changed uuid[];
  opened uuid;
  missed date;
  cutoff_start timestamptz;
  cutoff_end timestamptz;
begin
  if p_staff.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_staff.is_test then return '[]'::jsonb; end if;
  perform pg_advisory_xact_lock(413328501);
  with due as (
    select id, case when (opened_at at time zone 'Asia/Samarkand')::time < time '23:00'
      then (public._business_date(opened_at) + time '23:00') at time zone 'Asia/Samarkand'
      else (public._business_date(opened_at) + 1 + time '06:00') at time zone 'Asia/Samarkand'
      end as cutoff
      from public.shifts where status = 'open' and source = 'pos'
  ), closed as (
    update public.shifts s set status = 'closed', closed_at = due.cutoff, updated_at = clock_timestamp(), version = version + 1
      from due where s.id = due.id and due.cutoff <= p_at
      returning s.id
  ) select coalesce(array_agg(id), '{}'::uuid[]) into changed from closed;

  -- Recover a missed operational day once recorded orders arrive from an offline till.
  for missed in
    select distinct o.business_date from public.orders o
    where o.source = 'pos' and o.shift_id is null
      and o.business_date between greatest(local_day - 30, (select active_from from public.operational_shift_config)) and local_day
      and (o.created_at at time zone 'Asia/Samarkand')::time >= time '17:00'
      and (o.created_at at time zone 'Asia/Samarkand')::time < time '23:00'
      and (o.business_date + time '23:00') at time zone 'Asia/Samarkand' <= p_at
    order by o.business_date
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

create or replace function public.pos_roll_shift(p_token text)
returns jsonb language sql volatile security definer set search_path = '' as $$
  select public._roll_operational_shift(public._session_staff(p_token), now());
$$;
revoke all on function public.pos_roll_shift(text) from public;
grant execute on function public.pos_roll_shift(text) to anon, authenticated;

create or replace function public.pos_reconcile_shift(p_token text, p_shift_id uuid, p_initial_cash integer, p_counted_cash integer, p_notes text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._session_staff(p_token);
  s public.shifts;
begin
  if st.role not in ('admin', 'cashier') then raise exception 'forbidden' using errcode = '42501'; end if;
  if p_initial_cash not between 0 and 500000000 or p_counted_cash not between 0 and 500000000
     or (p_initial_cash is null and p_counted_cash is null) then
    raise exception 'invalid_cash' using errcode = '22023';
  end if;
  select * into s from public.shifts where id = p_shift_id and (source = 'dev_test') = st.is_test for update;
  if not found or (s.status = 'open' and p_counted_cash is not null)
      or (p_counted_cash is not null and s.counted_cash is not null)
      or (p_initial_cash is not null and (s.auto_window is null or s.opening_cash_confirmed_at is not null)) then
    raise exception 'shift_cannot_be_reconciled' using errcode = '22023';
  end if;
  update public.shifts set
    initial_cash = coalesce(p_initial_cash, initial_cash),
    opening_cash_confirmed_at = case when p_initial_cash is not null then clock_timestamp() else opening_cash_confirmed_at end,
    counted_cash = coalesce(p_counted_cash, counted_cash),
    notes = case when p_notes is not null then left(p_notes, 300) else notes end,
    updated_at = clock_timestamp(), version = version + 1
    where id = s.id;
  return (select to_jsonb(r) from public.shifts r where r.id = s.id);
end $$;
revoke all on function public.pos_reconcile_shift(text, uuid, integer, integer, text) from public;
grant execute on function public.pos_reconcile_shift(text, uuid, integer, integer, text) to anon, authenticated;
