begin;

insert into public.staff(id, name, role, pin_hash)
values ('00000000-0000-0000-0000-000000005001', 'Админ восстановления', 'admin', extensions.crypt('639812', extensions.gen_salt('bf', 4)));

set local role anon;
do $$
declare
  s text := public.pos_login('639812', 'backup-restore-test')->>'token';
  product jsonb := '{"id":"backup-live","nameRu":"Товар в продаже","price":14000,"categoryId":"chicken"}';
  missing jsonb := '{"id":"backup-missing","nameRu":"Товар из бэкапа","price":13000,"categoryId":"chicken","_backupRestore":true}';
  shift_id uuid := gen_random_uuid();
  order_id uuid := gen_random_uuid();
  shift_row jsonb;
  order_row jsonb;
  r jsonb;
begin
  perform public.pos_apply_mutation(s, gen_random_uuid(), 'menu.upsert', product);
  r := public.pos_apply_mutation(s, gen_random_uuid(), 'menu.upsert', '{"id":"backup-live","available":false,"needsReview":true}');
  if r #>> '{result,skipped}' is distinct from 'obsolete_reconciliation' then
    raise exception 'obsolete reconciliation was accepted: %', r;
  end if;
  perform public.pos_apply_mutation(s, gen_random_uuid(), 'legacy.menu', product || '{"price":1,"available":false,"isDeleted":true}');
  perform public.pos_apply_mutation(s, gen_random_uuid(), 'menu.upsert', product || '{"price":1,"available":false,"_backupRestore":true}');
  perform public.pos_apply_mutation(s, gen_random_uuid(), 'menu.upsert', missing);
  select value into r from jsonb_array_elements(public.public_menu()->'items') where value->>'id' = 'backup-live';
  if r->'available' is distinct from 'true'::jsonb or r->'price' is distinct from '14000'::jsonb then
    raise exception 'live catalog overwritten: %', r;
  end if;
  if exists (select 1 from jsonb_array_elements(public.public_menu()->'items') where value->>'id' = 'backup-missing') then
    raise exception 'recovered item published before review';
  end if;
  select value into r from jsonb_array_elements(public.pos_pull(s, null)->'menu') where value->>'id' = 'backup-missing';
  if r->'needs_review' is distinct from 'true'::jsonb or r->'available' is distinct from 'false'::jsonb then
    raise exception 'recovered item missing in review: %', r;
  end if;

  shift_row := jsonb_build_object('id', shift_id, 'openedAt', now(), 'status', 'open', 'initialCash', 5000, '_backupRestore', true);
  perform public.pos_apply_mutation(s, gen_random_uuid(), 'shift.upsert', shift_row);
  r := public.pos_apply_mutation(s, gen_random_uuid(), 'shift.upsert', shift_row || '{"status":"closed","closedAt":"2026-11-29T00:00:00Z"}');
  if r #>> '{result,skipped}' is distinct from 'exists' then
    raise exception 'backup could overwrite an existing shift: %', r;
  end if;

  order_row := jsonb_build_object('id', order_id, 'number', '900', 'type', 'takeaway', 'status', 'open',
    'paymentStatus', 'unpaid', 'total', 0, 'items', '[]'::jsonb, 'createdAt', now(), 'shiftId', shift_id, '_backupRestore', true);
  perform public.pos_apply_mutation(s, gen_random_uuid(), 'order.upsert', order_row);
  r := public.pos_apply_mutation(s, gen_random_uuid(), 'order.upsert', order_row || '{"status":"completed","paymentStatus":"paid","total":1000}');
  if r #>> '{result,skipped}' is distinct from 'exists' then
    raise exception 'backup could overwrite an existing order: %', r;
  end if;
  raise notice 'catalog and order backup restore guards passed';
end $$;
rollback;
