-- Rollback for 0012_geofence_accuracy.sql
begin;
drop function if exists public.request_manual_punch(uuid, text, timestamptz, numeric, numeric, numeric, text);
alter table public.attendance_corrections
  drop column if exists attempted_at, drop column if exists attempted_lat, drop column if exists attempted_lng,
  drop column if exists attempted_accuracy_m, drop column if exists attempted_distance_m, drop column if exists attempted_result;
drop function if exists public.company_save_office(uuid, uuid, text, numeric, numeric, integer, boolean, integer, integer);
alter table public.office_locations drop constraint if exists office_locations_accuracy_chk;
alter table public.office_locations drop column if exists accuracy_limit_m, drop column if exists accuracy_max_m;
alter table public.attendance_policies alter column max_accuracy_m set default 100;
commit;
