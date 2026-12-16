-- Daily Kharcha — migration 0010: Geofenced attendance (200 m), office locations,
-- per-employee geolocation toggle, On Duty / Partial Day / Shift requests,
-- attendance policies, calendar + geo audit visibility. Additive; replace the
-- two clock RPCs with geo-aware signatures (old calls keep working via defaults).
-- Rollback: 0010_geofence_attendance.down.sql (drop new objects only).

begin;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.office_locations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 100),
  latitude numeric(10,7) not null check (latitude between -90 and 90),
  longitude numeric(10,7) not null check (longitude between -180 and 180),
  radius_m integer not null default 200 check (radius_m between 1 and 5000),
  active boolean not null default true,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists office_locations_company_idx on public.office_locations(company_id, active);

create table if not exists public.employee_office_assignments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  office_id uuid not null references public.office_locations(id) on delete cascade,
  assigned_by uuid,
  created_at timestamptz not null default now(),
  unique (company_id, user_id, office_id)
);
create index if not exists employee_office_assignments_user_idx
  on public.employee_office_assignments(company_id, user_id);

create table if not exists public.attendance_geo_settings (
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  geolocation_required boolean not null default true,
  updated_by uuid,
  updated_at timestamptz not null default now(),
  primary key (company_id, user_id)
);

create table if not exists public.attendance_policies (
  company_id uuid primary key references public.companies(id) on delete cascade,
  max_accuracy_m integer not null default 100 check (max_accuracy_m between 10 and 5000),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

alter table public.attendance_requests
  drop constraint if exists attendance_requests_request_type_check;
alter table public.attendance_requests
  add constraint attendance_requests_request_type_check
  check (request_type in ('wfh','on_duty','partial_day','shift_swap'));
alter table public.attendance_requests
  add column if not exists from_time time,
  add column if not exists to_time time,
  add column if not exists requested_shift_id uuid references public.company_shifts(id) on delete set null;

alter table public.attendance_sessions
  add column if not exists clock_in_lat numeric(10,7),
  add column if not exists clock_in_lng numeric(10,7),
  add column if not exists clock_in_accuracy_m numeric(8,2),
  add column if not exists clock_in_distance_m numeric(10,2),
  add column if not exists clock_in_office_id uuid references public.office_locations(id) on delete set null,
  add column if not exists clock_in_result text,
  add column if not exists suspicious_in boolean not null default false,
  add column if not exists suspicious_in_reason text,
  add column if not exists clock_out_lat numeric(10,7),
  add column if not exists clock_out_lng numeric(10,7),
  add column if not exists clock_out_accuracy_m numeric(8,2),
  add column if not exists clock_out_distance_m numeric(10,2),
  add column if not exists clock_out_office_id uuid references public.office_locations(id) on delete set null,
  add column if not exists clock_out_result text,
  add column if not exists suspicious_out boolean not null default false,
  add column if not exists suspicious_out_reason text;

-- ---------------------------------------------------------------------------
-- Haversine distance (metres) — authoritative geofence maths on the server
-- ---------------------------------------------------------------------------
create or replace function private.dk_haversine_m(
  p_lat1 numeric, p_lng1 numeric, p_lat2 numeric, p_lng2 numeric)
returns numeric language sql immutable as $$
  select 6371000 * 2 * asin(least(1.0::double precision, sqrt(
    power(sin(radians((p_lat2 - p_lat1)::double precision) / 2), 2)
    + cos(radians(p_lat1::double precision)) * cos(radians(p_lat2::double precision))
      * power(sin(radians((p_lng2 - p_lng1)::double precision) / 2), 2)
  )));
$$;

create or replace function private.dk_geo_policy(p_company uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object('company_id', p.company_id, 'max_accuracy_m', p.max_accuracy_m, 'updated_at', p.updated_at)
     from public.attendance_policies p where p.company_id = p_company),
    jsonb_build_object('company_id', p_company, 'max_accuracy_m', 100));
$$;

create or replace function private.dk_geo_required(p_company uuid, p_user uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce((select g.geolocation_required from public.attendance_geo_settings g
                   where g.company_id = p_company and g.user_id = p_user), true);
$$;

create or replace function private.dk_geo_bypass(p_company uuid, p_user uuid, p_date date)
returns text language sql stable security definer set search_path = '' as $$
  select r.request_type from public.attendance_requests r
  where r.company_id = p_company and r.user_id = p_user
    and r.status = 'approved'
    and r.request_type in ('wfh','on_duty')
    and p_date between r.start_date and r.end_date
  order by case r.request_type when 'on_duty' then 1 else 2 end
  limit 1;
$$;

-- Returns {ok, result, distance_m, office_id, office_name, radius_m, suspicious, reason,
--          error_code, message, max_accuracy_m}. Never trusts the client's "inside" flag.
create or replace function private.dk_geo_check(
  p_company uuid, p_user uuid, p_date date,
  p_lat numeric, p_lng numeric, p_accuracy_m numeric)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  pol numeric;
  bypass text;
  v_required boolean;
  o record;
  d numeric;
  near_id uuid := null;
  near_name text := null;
  near_radius integer := null;
  near_d numeric := null;
  has_office boolean := false;
  suspicious boolean := false;
  reason text := null;
begin
  pol := (private.dk_geo_policy(p_company)->>'max_accuracy_m')::numeric;
  bypass := private.dk_geo_bypass(p_company, p_user, p_date);
  if bypass is not null then
    return jsonb_build_object('ok', true, 'result', bypass || '_bypass', 'suspicious', false,
      'max_accuracy_m', pol, 'distance_m', null, 'office_id', null, 'office_name', null, 'radius_m', null);
  end if;
  v_required := private.dk_geo_required(p_company, p_user);
  if not v_required then
    return jsonb_build_object('ok', true, 'result', 'not_required', 'suspicious', false,
      'max_accuracy_m', pol, 'distance_m', null, 'office_id', null, 'office_name', null, 'radius_m', null);
  end if;
  if p_lat is null or p_lng is null then
    return jsonb_build_object('ok', false, 'error_code', 'LOCATION_REQUIRED',
      'message', 'Location is required for Clock In/Out. Allow location permission and retry.');
  end if;
  if p_lat < -90 or p_lat > 90 or p_lng < -180 or p_lng > 180 then
    return jsonb_build_object('ok', false, 'error_code', 'GPS_UNAVAILABLE', 'message', 'Location reading is invalid. Retry.');
  end if;
  if p_accuracy_m is null then
    return jsonb_build_object('ok', false, 'error_code', 'LOW_ACCURACY', 'message', 'Location accuracy is missing. Move to an open area and retry.');
  end if;
  if p_accuracy_m > pol then
    return jsonb_build_object('ok', false, 'error_code', 'LOW_ACCURACY',
      'message', 'GPS accuracy is too low (±' || round(p_accuracy_m) || ' m, maximum ±' || round(pol) || ' m). Move to an open area and retry.');
  end if;

  for o in
    select ol.id, ol.name, ol.latitude, ol.longitude, ol.radius_m
    from public.employee_office_assignments a
    join public.office_locations ol on ol.id = a.office_id
    where a.company_id = p_company and a.user_id = p_user and ol.active
  loop
    has_office := true;
    d := private.dk_haversine_m(p_lat, p_lng, o.latitude, o.longitude);
    if near_d is null or d < near_d then
      near_id := o.id; near_name := o.name; near_radius := o.radius_m; near_d := d;
    end if;
  end loop;

  if not has_office or near_id is null then
    return jsonb_build_object('ok', false, 'error_code', 'NO_OFFICE_ASSIGNED',
      'message', 'No office location is assigned to you. Contact HR/Admin.');
  end if;

  d := near_d::numeric;
  if d <= near_radius then
    if p_accuracy_m > pol * 0.8 then suspicious := true; reason := 'low_accuracy_near_limit';
    elsif d > near_radius * 0.95 then suspicious := true; reason := 'near_boundary'; end if;
    return jsonb_build_object('ok', true, 'result', 'inside', 'distance_m', round(d, 1),
      'office_id', near_id, 'office_name', near_name, 'radius_m', near_radius,
      'suspicious', suspicious, 'reason', reason, 'max_accuracy_m', pol);
  else
    return jsonb_build_object('ok', false, 'error_code', 'OUTSIDE_RADIUS', 'distance_m', round(d, 1),
      'office_id', near_id, 'office_name', near_name, 'radius_m', near_radius, 'max_accuracy_m', pol,
      'message', 'You are ' || round(d) || ' m from ' || near_name || ' (allowed radius ' || near_radius || ' m).');
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- Geo-aware clock RPCs (replace 0007 signatures; named args stay compatible)
-- ---------------------------------------------------------------------------
drop function if exists public.attendance_clock_in(uuid);
drop function if exists public.attendance_clock_out(uuid);

create or replace function public.attendance_clock_in(
  p_company uuid,
  p_lat numeric default null,
  p_lng numeric default null,
  p_accuracy_m numeric default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  anchor record;
  v_id uuid;
  v_now timestamptz := now();
  g jsonb;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if exists (select 1 from public.attendance_sessions where company_id = p_company and user_id = auth.uid() and clock_out_at is null) then
    raise exception 'You already have an open session. Clock out first.';
  end if;
  select * into anchor from private.dk_clock_anchor(p_company, auth.uid(), v_now);
  g := private.dk_geo_check(p_company, auth.uid(), anchor.work_date, p_lat, p_lng, p_accuracy_m);
  if not coalesce((g->>'ok')::boolean, false) then
    raise exception using message = coalesce(g->>'message', 'Location check failed.'),
      detail = coalesce(g->>'error_code', 'GEO_FAILED'), errcode = 'P0001';
  end if;
  insert into public.attendance_sessions
    (company_id, user_id, work_date, shift_id, clock_in_at,
     clock_in_lat, clock_in_lng, clock_in_accuracy_m, clock_in_distance_m, clock_in_office_id,
     clock_in_result, suspicious_in, suspicious_in_reason, created_by, updated_by)
  values
    (p_company, auth.uid(), anchor.work_date, anchor.shift_id, v_now,
     case when g->>'result' in ('inside') then p_lat else null end,
     case when g->>'result' in ('inside') then p_lng else null end,
     case when g->>'result' in ('inside') then p_accuracy_m else null end,
     (g->>'distance_m')::numeric, (g->>'office_id')::uuid,
     g->>'result', coalesce((g->>'suspicious')::boolean, false), g->>'reason',
     auth.uid(), auth.uid())
  returning id into v_id;
  perform private.dk_audit(p_company, 'attendance_clock_in', 'attendance_sessions', v_id,
    jsonb_build_object('work_date', anchor.work_date, 'geo_result', g->>'result',
                       'distance_m', g->>'distance_m', 'suspicious', g->>'suspicious'));
  return private.dk_day_json(p_company, auth.uid(), anchor.work_date)
         || jsonb_build_object('server_now', now(), 'timezone', private.dk_company_tz(p_company), 'geo', g);
end;
$$;

create or replace function public.attendance_clock_out(
  p_session_id uuid default null,
  p_lat numeric default null,
  p_lng numeric default null,
  p_accuracy_m numeric default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s public.attendance_sessions%rowtype;
  v_now timestamptz := now();
  g jsonb;
  susp boolean;
  reason text;
  travel_m numeric;
  hours numeric;
  speed_kmh numeric;
begin
  select * into s from public.attendance_sessions
  where company_id in (select company_id from public.company_memberships where user_id = auth.uid() and status = 'active')
    and user_id = auth.uid() and clock_out_at is null
    and (p_session_id is null or id = p_session_id)
  order by clock_in_at desc limit 1;
  if not found then raise exception 'No open attendance session found.'; end if;

  g := private.dk_geo_check(s.company_id, auth.uid(), s.work_date, p_lat, p_lng, p_accuracy_m);
  if not coalesce((g->>'ok')::boolean, false) then
    raise exception using message = coalesce(g->>'message', 'Location check failed.'),
      detail = coalesce(g->>'error_code', 'GEO_FAILED'), errcode = 'P0001';
  end if;

  susp := coalesce((g->>'suspicious')::boolean, false);
  reason := g->>'reason';
  -- Impossibility check between an inside clock-in and clock-out
  if g->>'result' = 'inside' and s.clock_in_lat is not null and s.clock_in_lng is not null then
    travel_m := private.dk_haversine_m(s.clock_in_lat, s.clock_in_lng, p_lat, p_lng);
    hours := greatest(extract(epoch from (v_now - s.clock_in_at)) / 3600.0, 1.0 / 3600.0);
    speed_kmh := (travel_m / 1000.0) / hours;
    if speed_kmh > 200 then
      susp := true;
      reason := concat_ws(',', nullif(reason, ''), 'impossible_travel');
    end if;
  end if;

  update public.attendance_sessions
    set clock_out_at = greatest(v_now, clock_in_at),
        clock_out_lat = case when g->>'result' = 'inside' then p_lat else null end,
        clock_out_lng = case when g->>'result' = 'inside' then p_lng else null end,
        clock_out_accuracy_m = case when g->>'result' = 'inside' then p_accuracy_m else null end,
        clock_out_distance_m = (g->>'distance_m')::numeric,
        clock_out_office_id = (g->>'office_id')::uuid,
        clock_out_result = g->>'result',
        suspicious_out = susp, suspicious_out_reason = reason,
        updated_by = auth.uid(), updated_at = now()
  where id = s.id;
  perform private.dk_audit(s.company_id, 'attendance_clock_out', 'attendance_sessions', s.id,
    jsonb_build_object('work_date', s.work_date, 'geo_result', g->>'result',
                       'distance_m', g->>'distance_m', 'suspicious', susp));
  return private.dk_day_json(s.company_id, auth.uid(), s.work_date)
         || jsonb_build_object('server_now', now(), 'timezone', private.dk_company_tz(s.company_id), 'geo', g);
end;
$$;

-- ---------------------------------------------------------------------------
-- Geo status (assigned offices, toggle, bypass) for the clock UI
-- ---------------------------------------------------------------------------
create or replace function public.my_attendance_geo_status(p_company uuid, p_date date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  d date;
  tz text := private.dk_company_tz(p_company);
  req boolean;
  bypass text;
  offs jsonb;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  d := coalesce(p_date, (now() at time zone tz)::date);
  req := private.dk_geo_required(p_company, auth.uid());
  bypass := private.dk_geo_bypass(p_company, auth.uid(), d);
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', ol.id, 'name', ol.name, 'latitude', ol.latitude, 'longitude', ol.longitude, 'radius_m', ol.radius_m
  ) order by ol.name), '[]'::jsonb)
  into offs
  from public.employee_office_assignments a
  join public.office_locations ol on ol.id = a.office_id
  where a.company_id = p_company and a.user_id = auth.uid() and ol.active;
  return jsonb_build_object(
    'date', d,
    'geolocation_required', req,
    'bypass', bypass,
    'skip_location', (not req) or bypass is not null,
    'max_accuracy_m', (private.dk_geo_policy(p_company)->>'max_accuracy_m')::int,
    'offices', offs,
    'timezone', tz
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Office / toggle / policy management (HR/Admin)
-- ---------------------------------------------------------------------------
create or replace function public.company_list_offices(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', o.id, 'name', o.name, 'latitude', o.latitude, 'longitude', o.longitude,
      'radius_m', o.radius_m, 'active', o.active,
      'assigned_count', (select count(*) from public.employee_office_assignments a where a.office_id = o.id),
      'updated_at', o.updated_at
    ) order by o.active desc, o.name), '[]'::jsonb)
    from public.office_locations o where o.company_id = p_company
  );
end;
$$;

create or replace function public.company_save_office(
  p_company uuid,
  p_id uuid default null,
  p_name text default null,
  p_lat numeric default null,
  p_lng numeric default null,
  p_radius_m integer default 200,
  p_active boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.office_locations%rowtype;
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can manage office locations.' using errcode = '42501'; end if;
  if p_name is null or length(btrim(p_name)) < 1 then raise exception 'Office name is required.'; end if;
  if p_lat is null or p_lat < -90 or p_lat > 90 then raise exception 'Latitude must be between -90 and 90.'; end if;
  if p_lng is null or p_lng < -180 or p_lng > 180 then raise exception 'Longitude must be between -180 and 180.'; end if;
  if coalesce(p_radius_m, 200) < 1 or p_radius_m > 5000 then raise exception 'Radius must be between 1 and 5000 m.'; end if;
  if p_id is null then
    insert into public.office_locations (company_id, name, latitude, longitude, radius_m, active, created_by, updated_by)
    values (p_company, btrim(p_name), p_lat, p_lng, coalesce(p_radius_m, 200), coalesce(p_active, true), auth.uid(), auth.uid())
    returning * into v;
  else
    update public.office_locations
      set name = btrim(p_name), latitude = p_lat, longitude = p_lng,
          radius_m = coalesce(p_radius_m, 200), active = coalesce(p_active, true),
          updated_by = auth.uid(), updated_at = now()
    where id = p_id and company_id = p_company returning * into v;
    if not found then raise exception 'Office location not found.'; end if;
  end if;
  perform private.dk_audit(p_company, 'office_saved', 'office_locations', v.id,
    jsonb_build_object('name', v.name, 'latitude', v.latitude, 'longitude', v.longitude, 'radius_m', v.radius_m));
  return jsonb_build_object('id', v.id, 'name', v.name, 'latitude', v.latitude, 'longitude', v.longitude, 'radius_m', v.radius_m, 'active', v.active);
end;
$$;

create or replace function public.company_archive_office(p_office_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare o public.office_locations%rowtype;
begin
  select * into o from public.office_locations where id = p_office_id;
  if not found then raise exception 'Office location not found.'; end if;
  if not private.dk_is_hr(o.company_id) then raise exception 'Only HR/Admin can archive office locations.' using errcode = '42501'; end if;
  update public.office_locations set active = false, updated_by = auth.uid(), updated_at = now() where id = o.id;
  perform private.dk_audit(o.company_id, 'office_archived', 'office_locations', o.id, jsonb_build_object('name', o.name));
  return jsonb_build_object('id', o.id, 'active', false);
end;
$$;

create or replace function public.company_assign_office(
  p_company uuid, p_user uuid, p_office_id uuid, p_assign boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can assign office locations.' using errcode = '42501'; end if;
  if not private.dk_is_member(p_company, p_user) then raise exception 'Employee is not an active member.'; end if;
  if not exists (select 1 from public.office_locations where id = p_office_id and company_id = p_company) then
    raise exception 'Office location not found.'; end if;
  if p_assign then
    insert into public.employee_office_assignments (company_id, user_id, office_id, assigned_by)
    values (p_company, p_user, p_office_id, auth.uid())
    on conflict (company_id, user_id, office_id) do nothing;
  else
    delete from public.employee_office_assignments
    where company_id = p_company and user_id = p_user and office_id = p_office_id;
  end if;
  perform private.dk_audit(p_company, case when p_assign then 'office_assigned' else 'office_unassigned' end,
    'employee_office_assignments', p_office_id, jsonb_build_object('user_id', p_user));
  return jsonb_build_object('user_id', p_user, 'office_id', p_office_id, 'assigned', p_assign);
end;
$$;

create or replace function public.company_list_office_assignments(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can view office assignments.' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object('user_id', x.user_id, 'office_ids', x.office_ids, 'full_name', x.full_name)
      order by x.full_name), '[]'::jsonb)
    from (
      select m.user_id, p.full_name,
             coalesce((select jsonb_agg(a.office_id) from public.employee_office_assignments a
                       where a.company_id = m.company_id and a.user_id = m.user_id), '[]'::jsonb) as office_ids
      from public.company_memberships m
      join public.profiles p on p.id = m.user_id
      where m.company_id = p_company and m.status = 'active'
    ) x
  );
end;
$$;

create or replace function public.company_set_geolocation_required(
  p_company uuid,
  p_user uuid default null,
  p_required boolean default true,
  p_user_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  u uuid;
  count_n integer := 0;
  ids uuid[];
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can change the geolocation setting.' using errcode = '42501'; end if;
  if p_user_ids is not null and array_length(p_user_ids, 1) > 0 then ids := p_user_ids;
  elsif p_user is not null then ids := array[p_user];
  else raise exception 'Provide an employee or a list of employees.'; end if;
  foreach u in array ids loop
    if not private.dk_is_member(p_company, u) then raise exception 'Employee % is not an active member.', u; end if;
    insert into public.attendance_geo_settings (company_id, user_id, geolocation_required, updated_by, updated_at)
    values (p_company, u, coalesce(p_required, true), auth.uid(), now())
    on conflict (company_id, user_id) do update
      set geolocation_required = excluded.geolocation_required, updated_by = auth.uid(), updated_at = now();
    count_n := count_n + 1;
  end loop;
  perform private.dk_audit(p_company, 'geolocation_required_set', 'attendance_geo_settings', null,
    jsonb_build_object('required', coalesce(p_required, true), 'user_ids', to_jsonb(ids), 'count', count_n));
  return jsonb_build_object('updated', count_n, 'geolocation_required', coalesce(p_required, true));
end;
$$;

create or replace function public.company_list_geolocation_settings(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can view geolocation settings.' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', x.user_id, 'full_name', x.full_name,
      'geolocation_required', x.geolocation_required,
      'updated_at', x.updated_at, 'updated_by', x.updated_by
    ) order by x.full_name), '[]'::jsonb)
    from (
      select m.user_id, p.full_name, coalesce(g.geolocation_required, true) as geolocation_required, g.updated_at, g.updated_by
      from public.company_memberships m
      join public.profiles p on p.id = m.user_id
      left join public.attendance_geo_settings g on g.company_id = m.company_id and g.user_id = m.user_id
      where m.company_id = p_company and m.status = 'active'
    ) x
  );
end;
$$;

create or replace function public.attendance_policy_get(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  return private.dk_geo_policy(p_company);
end;
$$;

create or replace function public.attendance_policy_save(p_company uuid, p_max_accuracy_m integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can update attendance policy.' using errcode = '42501'; end if;
  if p_max_accuracy_m is null or p_max_accuracy_m < 10 or p_max_accuracy_m > 5000 then
    raise exception 'Accuracy limit must be between 10 and 5000 metres.'; end if;
  insert into public.attendance_policies (company_id, max_accuracy_m, updated_by, updated_at)
  values (p_company, p_max_accuracy_m, auth.uid(), now())
  on conflict (company_id) do update set max_accuracy_m = excluded.max_accuracy_m, updated_by = auth.uid(), updated_at = now();
  perform private.dk_audit(p_company, 'attendance_policy_updated', 'attendance_policies', null,
    jsonb_build_object('max_accuracy_m', p_max_accuracy_m));
  return private.dk_geo_policy(p_company);
end;
$$;

-- ---------------------------------------------------------------------------
-- Extra request types: On Duty, Partial Day, Shift/Weekly-Off swap request
-- ---------------------------------------------------------------------------
create or replace function public.apply_on_duty(p_company uuid, p_start date, p_end date, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if p_start is null or p_end is null or p_end < p_start then raise exception 'Choose a valid date range.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then raise exception 'Reason is required.'; end if;
  if exists (select 1 from public.attendance_requests r where r.company_id = p_company and r.user_id = auth.uid()
             and r.request_type = 'on_duty' and r.status in ('pending','approved')
             and daterange(r.start_date, r.end_date, '[]') && daterange(p_start, p_end, '[]')) then
    raise exception 'An overlapping On Duty request already exists.';
  end if;
  insert into public.attendance_requests (company_id, user_id, request_type, start_date, end_date, reason)
  values (p_company, auth.uid(), 'on_duty', p_start, p_end, btrim(p_reason)) returning id into v_id;
  perform private.dk_audit(p_company, 'on_duty_applied', 'attendance_requests', v_id, jsonb_build_object('start_date', p_start, 'end_date', p_end));
  return jsonb_build_object('id', v_id, 'status', 'pending', 'request_type', 'on_duty');
end;
$$;

create or replace function public.apply_partial_day(
  p_company uuid, p_date date, p_from_time time, p_to_time time, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if p_date is null then raise exception 'Choose a date.'; end if;
  if p_from_time is null or p_to_time is null or p_to_time <= p_from_time then raise exception 'Choose valid start and end times.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then raise exception 'Reason is required.'; end if;
  if exists (select 1 from public.attendance_requests r where r.company_id = p_company and r.user_id = auth.uid()
             and r.request_type = 'partial_day' and r.status in ('pending','approved') and r.start_date = p_date) then
    raise exception 'A partial day request already exists for this date.';
  end if;
  insert into public.attendance_requests (company_id, user_id, request_type, start_date, end_date, from_time, to_time, reason)
  values (p_company, auth.uid(), 'partial_day', p_date, p_date, p_from_time, p_to_time, btrim(p_reason)) returning id into v_id;
  perform private.dk_audit(p_company, 'partial_day_applied', 'attendance_requests', v_id, jsonb_build_object('date', p_date));
  return jsonb_build_object('id', v_id, 'status', 'pending', 'request_type', 'partial_day');
end;
$$;

create or replace function public.apply_shift_swap(
  p_company uuid, p_date date, p_requested_shift_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_id uuid;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if p_date is null or p_requested_shift_id is null then raise exception 'Choose a date and shift.'; end if;
  if not exists (select 1 from public.company_shifts s where s.id = p_requested_shift_id and s.company_id = p_company and s.is_active) then
    raise exception 'Requested shift not found.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then raise exception 'Reason is required.'; end if;
  insert into public.attendance_requests (company_id, user_id, request_type, start_date, end_date, requested_shift_id, reason)
  values (p_company, auth.uid(), 'shift_swap', p_date, p_date, p_requested_shift_id, btrim(p_reason)) returning id into v_id;
  perform private.dk_audit(p_company, 'shift_swap_requested', 'attendance_requests', v_id, jsonb_build_object('date', p_date, 'shift_id', p_requested_shift_id));
  return jsonb_build_object('id', v_id, 'status', 'pending', 'request_type', 'shift_swap');
end;
$$;

-- ---------------------------------------------------------------------------
-- Calendar + geo location visibility + suspicious punch review
-- ---------------------------------------------------------------------------
create or replace function public.attendance_calendar(p_company uuid, p_month date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  m date := date_trunc('month', coalesce(p_month, (now() at time zone tz)::date))::date;
  e date;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  e := (m + interval '1 month - 1 day')::date;
  return jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'days', (
    select coalesce(jsonb_agg(private.dk_day_json(p_company, auth.uid(), d::date) order by d), '[]'::jsonb)
    from generate_series(m, e, interval '1 day') d
  ));
end;
$$;

create or replace function public.attendance_session_locations(
  p_company uuid, p_from date, p_to date, p_user uuid default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare target uuid := coalesce(p_user, auth.uid());
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if target <> auth.uid() and not private.dk_is_hr(p_company) then
    raise exception 'Punch locations are visible only to HR/Admin and the employee.' using errcode = '42501';
  end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'user_id', s.user_id, 'work_date', s.work_date,
      'clock_in_at', s.clock_in_at, 'clock_out_at', s.clock_out_at,
      'clock_in_lat', s.clock_in_lat, 'clock_in_lng', s.clock_in_lng,
      'clock_in_accuracy_m', s.clock_in_accuracy_m, 'clock_in_distance_m', s.clock_in_distance_m,
      'clock_in_result', s.clock_in_result, 'clock_in_office', oi.name,
      'suspicious_in', s.suspicious_in, 'suspicious_in_reason', s.suspicious_in_reason,
      'clock_out_lat', s.clock_out_lat, 'clock_out_lng', s.clock_out_lng,
      'clock_out_accuracy_m', s.clock_out_accuracy_m, 'clock_out_distance_m', s.clock_out_distance_m,
      'clock_out_result', s.clock_out_result, 'clock_out_office', oo.name,
      'suspicious_out', s.suspicious_out, 'suspicious_out_reason', s.suspicious_out_reason
    ) order by s.clock_in_at desc), '[]'::jsonb)
    from public.attendance_sessions s
    left join public.office_locations oi on oi.id = s.clock_in_office_id
    left join public.office_locations oo on oo.id = s.clock_out_office_id
    where s.company_id = p_company and s.user_id = target
      and s.work_date between p_from and p_to
  );
end;
$$;

create or replace function public.company_suspicious_punches(p_company uuid, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can review suspicious punches.' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', s.id, 'user_id', s.user_id, 'employee_name', p.full_name, 'work_date', s.work_date,
      'clock_in_at', s.clock_in_at, 'clock_out_at', s.clock_out_at,
      'clock_in_result', s.clock_in_result, 'clock_out_result', s.clock_out_result,
      'clock_in_distance_m', s.clock_in_distance_m, 'clock_out_distance_m', s.clock_out_distance_m,
      'clock_in_accuracy_m', s.clock_in_accuracy_m, 'clock_out_accuracy_m', s.clock_out_accuracy_m,
      'suspicious_in', s.suspicious_in, 'suspicious_in_reason', s.suspicious_in_reason,
      'suspicious_out', s.suspicious_out, 'suspicious_out_reason', s.suspicious_out_reason
    ) order by s.work_date desc, s.clock_in_at desc), '[]'::jsonb)
    from public.attendance_sessions s
    join public.profiles p on p.id = s.user_id
    where s.company_id = p_company and s.work_date between p_from and p_to
      and (s.suspicious_in or s.suspicious_out)
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS & grants
-- ---------------------------------------------------------------------------
alter table public.office_locations enable row level security;
alter table public.employee_office_assignments enable row level security;
alter table public.attendance_geo_settings enable row level security;
alter table public.attendance_policies enable row level security;

drop policy if exists office_locations_select on public.office_locations;
create policy office_locations_select on public.office_locations for select to authenticated
  using (private.dk_is_member(company_id));

drop policy if exists employee_office_assignments_select on public.employee_office_assignments;
create policy employee_office_assignments_select on public.employee_office_assignments for select to authenticated
  using (user_id = auth.uid() or private.dk_is_hr(company_id));

drop policy if exists attendance_geo_settings_select on public.attendance_geo_settings;
create policy attendance_geo_settings_select on public.attendance_geo_settings for select to authenticated
  using (private.dk_is_hr(company_id));

drop policy if exists attendance_policies_select on public.attendance_policies;
create policy attendance_policies_select on public.attendance_policies for select to authenticated
  using (private.dk_is_member(company_id));

revoke insert, update, delete on public.office_locations from authenticated, anon;
revoke insert, update, delete on public.employee_office_assignments from authenticated, anon;
revoke insert, update, delete on public.attendance_geo_settings from authenticated, anon;
revoke insert, update, delete on public.attendance_policies from authenticated, anon;

-- Tighten attendance_sessions reads: punch locations only for the employee and HR/Admin.
drop policy if exists attendance_sessions_select on public.attendance_sessions;
create policy attendance_sessions_select on public.attendance_sessions for select to authenticated
  using (user_id = auth.uid() or private.dk_is_hr(company_id));

grant execute on function public.attendance_clock_in(uuid, numeric, numeric, numeric) to authenticated;
grant execute on function public.attendance_clock_out(uuid, numeric, numeric, numeric) to authenticated;
grant execute on function public.my_attendance_geo_status(uuid, date) to authenticated;
grant execute on function public.company_list_offices(uuid) to authenticated;
grant execute on function public.company_save_office(uuid, uuid, text, numeric, numeric, integer, boolean) to authenticated;
grant execute on function public.company_archive_office(uuid) to authenticated;
grant execute on function public.company_assign_office(uuid, uuid, uuid, boolean) to authenticated;
grant execute on function public.company_list_office_assignments(uuid) to authenticated;
grant execute on function public.company_set_geolocation_required(uuid, uuid, boolean, uuid[]) to authenticated;
grant execute on function public.company_list_geolocation_settings(uuid) to authenticated;
grant execute on function public.attendance_policy_get(uuid) to authenticated;
grant execute on function public.attendance_policy_save(uuid, integer) to authenticated;
grant execute on function public.apply_on_duty(uuid, date, date, text) to authenticated;
grant execute on function public.apply_partial_day(uuid, date, time, time, text) to authenticated;
grant execute on function public.apply_shift_swap(uuid, date, uuid, text) to authenticated;
grant execute on function public.attendance_calendar(uuid, date) to authenticated;
grant execute on function public.attendance_session_locations(uuid, date, date, uuid) to authenticated;
grant execute on function public.company_suspicious_punches(uuid, date, date) to authenticated;

commit;
