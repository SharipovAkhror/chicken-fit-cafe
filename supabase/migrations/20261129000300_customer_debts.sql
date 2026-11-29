create table if not exists public.customer_debts (
  id uuid primary key,
  customer_name text not null check (char_length(customer_name) between 1 and 100),
  phone text check (char_length(phone) <= 40),
  balance integer not null default 0 check (balance between 0 and 500000000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table if not exists public.customer_debt_entries (
  id uuid primary key,
  debt_id uuid not null references public.customer_debts(id),
  kind text not null check (kind in ('charge', 'payment', 'close')),
  amount integer not null check (amount between 1 and 500000000),
  balance_after integer not null check (balance_after between 0 and 500000000),
  staff_id uuid not null references public.staff(id),
  occurred_at timestamptz not null default now()
);
create index if not exists customer_debt_entries_history on public.customer_debt_entries(debt_id, occurred_at desc);
alter table public.customer_debts enable row level security;
alter table public.customer_debt_entries enable row level security;
revoke all on public.customer_debts, public.customer_debt_entries from public, anon, authenticated;

create or replace function public._debt_staff(p_token text)
returns public.staff language plpgsql stable security definer set search_path = '' as $$
declare st public.staff := public._session_staff(p_token);
begin
  if st.role not in ('admin','cashier') or st.is_test then raise exception 'forbidden' using errcode = '42501'; end if;
  return st;
end $$;
revoke all on function public._debt_staff(text) from public, anon, authenticated;

create or replace function public.pos_debts(p_token text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare st public.staff := public._debt_staff(p_token);
begin
  return jsonb_build_object(
    'outstanding', (select coalesce(sum(balance), 0) from public.customer_debts),
    'debts', coalesce((select jsonb_agg(to_jsonb(d) order by (d.balance = 0), d.updated_at desc, d.id)
      from public.customer_debts d), '[]'::jsonb));
end $$;

create or replace function public.pos_debt_history(p_token text, p_debt_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare st public.staff := public._debt_staff(p_token);
begin
  return coalesce((select jsonb_agg(to_jsonb(e) order by e.occurred_at desc, e.id) from (
    select j.id, j.kind, j.amount, j.balance_after, j.occurred_at, s.name as staff_name
    from public.customer_debt_entries j join public.staff s on s.id = j.staff_id
    where j.debt_id = p_debt_id order by j.occurred_at desc, j.id limit 100
  ) e), '[]'::jsonb);
end $$;

create or replace function public.pos_debt_apply(p_token text, p_entry_id uuid, p_debt_id uuid,
  p_kind text, p_amount integer, p_name text, p_phone text)
returns jsonb language plpgsql volatile security definer set search_path = '' as $$
declare
  st public.staff := public._debt_staff(p_token);
  d public.customer_debts;
  entry public.customer_debt_entries;
  amount integer := p_amount;
  next_balance bigint;
begin
  if p_entry_id is null or p_debt_id is null or p_kind is null or p_kind not in ('charge','payment','close')
     or p_amount is null or p_amount not between 1 and 500000000 then
    raise exception 'invalid_debt_entry' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_entry_id::text, 0));
  select * into entry from public.customer_debt_entries where id = p_entry_id;
  if found then
    if entry.debt_id <> p_debt_id or entry.kind <> p_kind or entry.amount <> p_amount then
      raise exception 'debt_entry_conflict' using errcode = '22023';
    end if;
    return jsonb_build_object('id', p_debt_id, 'duplicate', true);
  end if;

  if p_name is not null then
    if p_kind <> 'charge' or char_length(btrim(p_name)) not between 1 and 100
       or char_length(p_phone) > 40 then raise exception 'invalid_debt_customer' using errcode = '22023'; end if;
    insert into public.customer_debts(id, customer_name, phone)
    values (p_debt_id, btrim(p_name), nullif(btrim(p_phone), ''));
  end if;
  select * into d from public.customer_debts where id = p_debt_id for update;
  if not found then raise exception 'debt_not_found' using errcode = '22023'; end if;
  if p_kind = 'close' and amount <> d.balance then
    raise exception 'debt_balance_changed' using errcode = '22023';
  end if;
  next_balance := d.balance::bigint + case when p_kind = 'charge' then amount else -amount end;
  if amount <= 0 or next_balance not between 0 and 500000000 then
    raise exception 'invalid_debt_balance' using errcode = '22023';
  end if;
  update public.customer_debts set balance = next_balance, updated_at = clock_timestamp() where id = d.id;
  insert into public.customer_debt_entries(id, debt_id, kind, amount, balance_after, staff_id, occurred_at)
  values (p_entry_id, d.id, p_kind, amount, next_balance, st.id, clock_timestamp());
  return jsonb_build_object('id', d.id, 'duplicate', false);
end $$;

revoke all on function public.pos_debts(text), public.pos_debt_history(text, uuid),
  public.pos_debt_apply(text, uuid, uuid, text, integer, text, text) from public;
grant execute on function public.pos_debts(text), public.pos_debt_history(text, uuid),
  public.pos_debt_apply(text, uuid, uuid, text, integer, text, text) to anon, authenticated;
