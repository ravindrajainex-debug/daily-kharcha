-- Daily Kharcha — migration 0013: geofencing disabled by default for everyone.
-- Sets geolocation_required = false for every active company membership and
-- makes the fallback for future/unset employees false (opt-in per employee via
-- HR toggle). Office radius / accuracy data stays configured but is unused
-- until HR turns an employee's toggle back ON.
begin;
alter table public.attendance_geo_settings alter column geolocation_required set default false;

create or replace function private.dk_geo_required(p_company uuid, p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select g.geolocation_required from public.attendance_geo_settings g
                   where g.company_id = p_company and g.user_id = p_user), false);
$$;

insert into public.attendance_geo_settings (company_id, user_id, geolocation_required, updated_by, updated_at)
select m.company_id, m.user_id, false, null, now()
from public.company_memberships m
where m.status = 'active'
on conflict (company_id, user_id) do update
  set geolocation_required = false, updated_by = null, updated_at = now();
commit;
