-- Rollback for 0009_petty_cash_advance.sql (destroys advance data).
begin;
drop table if exists public.advance_status_history cascade;
drop table if exists public.advance_settlements cascade;
drop table if exists public.advance_requests cascade;
drop table if exists public.petty_cash_policies cascade;
do $$
declare r regprocedure;
begin
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'public'::regnamespace
             and proname = any(array[
               'advance_policy_get','advance_policy_save','advance_save_draft','advance_submit',
               'advance_cancel','advance_manager_review','advance_finance_review','advance_mark_paid',
               'advance_submit_settlement','advance_close_settlement','my_advances','advance_ledger',
               'advance_pending_overdue','advance_pending_approvals','dashboard_notifications'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'private'::regnamespace
             and proname = any(array['dk_policy_row','dk_advance_json','dk_advance_history','dk_advance_overdue','dk_advance_ledger_json'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
end $$;
commit;
