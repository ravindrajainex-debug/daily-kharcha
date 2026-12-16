-- Rollback for 0008_finance_core.sql (destroys compensation/PAN/bank data and
-- salary metadata added by this migration; existing salary_slips rows and
-- their original columns are preserved).
begin;
alter table public.salary_slips
  drop constraint if exists salary_slips_payment_status_chk,
  drop column if exists statutory,
  drop column if exists paid_by,
  drop column if exists paid_at,
  drop column if exists payment_status,
  drop column if exists paid_days,
  drop column if exists lop_days,
  drop column if exists working_days,
  drop column if exists pay_cycle_end,
  drop column if exists pay_cycle_start;
drop table if exists public.employee_bank_details cascade;
drop table if exists public.employee_compensation_revisions cascade;
drop table if exists public.employee_compensation cascade;
do $$
declare r regprocedure;
begin
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'public'::regnamespace
             and proname = any(array[
               'my_compensation','company_compensation_list','company_save_compensation',
               'company_save_bank_details','my_bank_details_masked','company_bank_details_masked',
               'employee_bank_details_reveal','salary_slip_detail','my_salary_slips','company_salary_slips',
               'company_save_salary_meta','finance_summary'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'private'::regnamespace
             and proname = any(array['dk_pii_key','dk_encrypt_text','dk_decrypt_text','dk_mask'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
end $$;
commit;
