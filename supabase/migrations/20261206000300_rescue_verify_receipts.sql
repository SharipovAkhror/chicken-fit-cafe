-- Verify receipt identities independently of totals from unrelated receipts in the same day.
create or replace function public.rescue_verify_receipts(p_token text, p_receipts jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare st public.staff := public._session_staff(p_token);
begin
  if st.role not in ('admin', 'cashier') or st.is_test then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if jsonb_typeof(p_receipts) is distinct from 'array' then
    raise exception 'invalid_receipt_batch' using errcode = '22023';
  end if;
  if jsonb_array_length(p_receipts) > 200 then
    raise exception 'receipt_batch_too_large' using errcode = '22023';
  end if;

  return (
    with actual as (
      select candidates.match_count, candidates.agree
      from jsonb_to_recordset(p_receipts) as expected(id uuid, legacy_id text, total integer, payment_status text, paid_day date)
      cross join lateral (
        select count(*) as match_count,
               count(*) filter (
                 where o.total_amount = expected.total and o.payment_status = expected.payment_status
                   and (expected.paid_day is null or public._business_date(o.paid_at) = expected.paid_day)
               ) as agree
        from public.orders o
        where o.source <> 'dev_test' and (o.id = expected.id or o.legacy_id = expected.legacy_id)
      ) candidates
    )
    select jsonb_build_object(
      'checked', count(*), 'missing', count(*) filter (where match_count = 0),
      'conflicting', count(*) filter (where match_count > 0 and (match_count <> 1 or agree <> 1))
    ) from actual
  );
end $$;

revoke execute on function public.rescue_verify_receipts(text, jsonb) from public, anon, authenticated;
grant execute on function public.rescue_verify_receipts(text, jsonb) to anon, authenticated;
