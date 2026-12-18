-- Rollback for 0013 (restores default-on fallback; per-employee rows keep their value)
begin;
alter table public.attendance_geo_settings alter column geolocation_required set default true;
create or replace function private.dk_geo_required(p_company uuid, p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select g.geolocation_required from public.attendance_geo_settings g
                   where g.company_id = p_company and g.user_id = p_user), true);
$$;
commit;
