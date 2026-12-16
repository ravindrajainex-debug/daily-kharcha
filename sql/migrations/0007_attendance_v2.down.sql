-- Rollback for 0007_attendance_v2.sql (destroys session/shift/WFH/correction
-- data; legacy public.attendance_records is untouched).
begin;
drop table if exists public.attendance_requests cascade;
drop table if exists public.attendance_corrections cascade;
drop table if exists public.attendance_sessions cascade;
drop table if exists public.company_shift_assignments cascade;
drop table if exists public.company_shifts cascade;
alter table public.companies drop column if exists timezone;
do $$
declare r regprocedure;
begin
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'public'::regnamespace
             and proname = any(array[
               'my_shift','my_attendance_day','my_attendance_history','my_attendance_stats',
               'attendance_clock_in','attendance_clock_out','apply_wfh','cancel_attendance_request',
               'review_attendance_request','request_attendance_correction','review_attendance_correction',
               'cancel_attendance_correction','company_save_shift','company_list_shifts',
               'company_delete_shift','company_assign_shift','dashboard_colleague_search'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'private'::regnamespace
             and proname = any(array['dk_company_tz','dk_shift_bounds','dk_resolve_shift',
               'dk_clock_anchor','dk_day_json','dk_is_platform'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
end $$;
commit;
