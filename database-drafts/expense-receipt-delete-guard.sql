-- Review and test in isolated database before production deployment.
-- Storage object metadata is read only; never delete storage rows directly.
begin;
create or replace function private.prevent_expense_delete_with_receipts()
returns trigger language plpgsql security definer set search_path='' as $$
begin
 if exists (
  select 1 from storage.objects o
  where o.bucket_id='expense-receipts'
    and split_part(o.name,'/',1)=old.company_id::text
    and split_part(o.name,'/',2)=old.id::text
 ) then
  raise exception 'Remove attached receipts before deleting this expense.' using errcode='23514';
 end if;
 return old;
end;
$$;
revoke all on function private.prevent_expense_delete_with_receipts() from public,anon,authenticated;
create trigger expense_receipt_delete_guard before delete on public.expenses
 for each row execute function private.prevent_expense_delete_with_receipts();
commit;
-- Test attached/unattached drafts, approved expense denial, cross-company access,
-- and concurrent receipt uploads versus deletion. This guard alone does not
-- serialize storage uploads; concurrency must be resolved before release.
-- Rollback: drop trigger expense_receipt_delete_guard on public.expenses;
-- drop function private.prevent_expense_delete_with_receipts();
