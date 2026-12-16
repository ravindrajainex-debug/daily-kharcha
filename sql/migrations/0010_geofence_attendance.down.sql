-- Rollback for 0010_geofence_attendance.sql (restores 0007 clock RPC signatures).
begin;
do $$
declare r regprocedure;
begin
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'public'::regnamespace
             and proname = any(array[
               'attendance_clock_in','attendance_clock_out','my_attendance_geo_status',
               'company_list_offices','company_save_office','company_archive_office',
               'company_assign_office','company_list_office_assignments',
               'company_set_geolocation_required','company_list_geolocation_settings',
               'attendance_policy_get','attendance_policy_save','apply_on_duty','apply_partial_day',
               'apply_shift_swap','attendance_calendar','attendance_session_locations',
               'company_suspicious_punches'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
  for r in select oid::regprocedure from pg_proc
           where pronamespace = 'private'::regnamespace
             and proname = any(array['dk_haversine_m','dk_geo_policy','dk_geo_required','dk_geo_bypass','dk_geo_check'])
  loop execute 'drop function if exists ' || r || ' cascade'; end loop;
end $$;
alter table public.attendance_requests
  drop constraint if exists attendance_requests_request_type_check,
  drop column if exists from_time,
  drop column if exists to_time,
  drop column if exists requested_shift_id;
alter table public.attendance_requests
  add constraint attendance_requests_request_type_check check (request_type in ('wfh'));
alter table public.attendance_sessions
  drop column if exists clock_in_lat, drop column if exists clock_in_lng,
  drop column if exists clock_in_accuracy_m, drop column if exists clock_in_distance_m,
  drop column if exists clock_in_office_id, drop column if exists clock_in_result,
  drop column if exists suspicious_in, drop column if exists suspicious_in_reason,
  drop column if exists clock_out_lat, drop column if exists clock_out_lng,
  drop column if exists clock_out_accuracy_m, drop column if exists clock_out_distance_m,
  drop column if exists clock_out_office_id, drop column if exists clock_out_result,
  drop column if exists suspicious_out, drop column if exists suspicious_out_reason;
drop table if exists public.attendance_policies cascade;
drop table if exists public.attendance_geo_settings cascade;
drop table if exists public.employee_office_assignments cascade;
drop table if exists public.office_locations cascade;
commit;
