-- Daily Kharcha — migration 0012: geofence accuracy rules (per-office limit/default
-- 150 m + max 250 m), accuracy-above-limit HR flag, manual punch request with
-- attempted time/location. Server remains the only validator (Haversine).
begin;

alter table public.office_locations
  add column if not exists accuracy_limit_m integer not null default 150,
  add column if not exists accuracy_max_m integer not null default 250;
alter table public.office_locations drop constraint if exists office_locations_accuracy_chk;
alter table public.office_locations add constraint office_locations_accuracy_chk
  check (accuracy_limit_m between 10 and 2500 and accuracy_max_m between accuracy_limit_m and 5000);
alter table public.attendance_policies alter column max_accuracy_m set default 150;

alter table public.attendance_corrections
  add column if not exists attempted_at timestamptz,
  add column if not exists attempted_lat numeric(10,7),
  add column if not exists attempted_lng numeric(10,7),
  add column if not exists attempted_accuracy_m numeric(8,2),
  add column if not exists attempted_distance_m numeric(10,2),
  add column if not exists attempted_result text;

create or replace function private.dk_geo_policy(p_company uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object('company_id', p.company_id, 'max_accuracy_m', p.max_accuracy_m, 'updated_at', p.updated_at)
     from public.attendance_policies p where p.company_id = p_company),
    jsonb_build_object('company_id', p_company, 'max_accuracy_m', 150));
$$;

-- Accuracy rules (distance measured from office centre by Haversine):
--   * accuracy <= office.accuracy_limit_m and distance <= radius_m -> allowed (inside)
--   * accuracy <= office.accuracy_max_m (default 250) and distance <= radius_m -> allowed + flagged for HR review
--   * accuracy > office.accuracy_max_m -> rejected (LOW_ACCURACY) even if inside
--   * distance > radius_m -> rejected with distance (OUTSIDE_RADIUS)
create or replace function private.dk_geo_check(
  p_company uuid, p_user uuid, p_date date,
  p_lat numeric, p_lng numeric, p_accuracy_m numeric)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  bypass text;
  v_required boolean;
  o record;
  d numeric;
  near_id uuid := null;
  near_name text := null;
  near_radius integer := null;
  near_limit integer := 150;
  near_max integer := 250;
  near_d numeric := null;
  suspicious boolean := false;
  reason text := null;
  reasons text[] := array[]::text[];
begin
  bypass := private.dk_geo_bypass(p_company, p_user, p_date);
  if bypass is not null then
    return jsonb_build_object('ok', true, 'result', bypass || '_bypass', 'suspicious', false,
      'distance_m', null, 'office_id', null, 'office_name', null, 'radius_m', null,
      'accuracy_limit_m', 150, 'accuracy_max_m', 250, 'max_accuracy_m', 150);
  end if;
  v_required := private.dk_geo_required(p_company, p_user);
  if not v_required then
    return jsonb_build_object('ok', true, 'result', 'not_required', 'suspicious', false,
      'distance_m', null, 'office_id', null, 'office_name', null, 'radius_m', null,
      'accuracy_limit_m', 150, 'accuracy_max_m', 250, 'max_accuracy_m', 150);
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

  for o in
    select ol.id, ol.name, ol.latitude, ol.longitude, ol.radius_m,
           coalesce(ol.accuracy_limit_m, 150) as accuracy_limit_m,
           coalesce(ol.accuracy_max_m, 250) as accuracy_max_m
    from public.employee_office_assignments a
    join public.office_locations ol on ol.id = a.office_id
    where a.company_id = p_company and a.user_id = p_user and ol.active
  loop
    d := private.dk_haversine_m(p_lat, p_lng, o.latitude, o.longitude);
    if near_d is null or d < near_d then
      near_id := o.id; near_name := o.name; near_radius := o.radius_m;
      near_limit := o.accuracy_limit_m; near_max := o.accuracy_max_m; near_d := d;
    end if;
  end loop;

  if near_id is null then
    return jsonb_build_object('ok', false, 'error_code', 'NO_OFFICE_ASSIGNED',
      'message', 'No office location is assigned to you. Contact HR/Admin.');
  end if;

  if p_accuracy_m > near_max then
    return jsonb_build_object('ok', false, 'error_code', 'LOW_ACCURACY',
      'accuracy_m', round(p_accuracy_m), 'accuracy_limit_m', near_limit, 'accuracy_max_m', near_max,
      'office_name', near_name,
      'message', 'GPS accuracy is too low (±' || round(p_accuracy_m) || ' m). Maximum allowed is ±' || near_max
                 || ' m for ' || near_name || '. Move to an open area or near a window and retry, or request a manual punch.');
  end if;

  d := near_d::numeric;
  if d > near_radius then
    return jsonb_build_object('ok', false, 'error_code', 'OUTSIDE_RADIUS', 'distance_m', round(d, 1),
      'accuracy_m', round(p_accuracy_m), 'accuracy_limit_m', near_limit, 'accuracy_max_m', near_max,
      'office_id', near_id, 'office_name', near_name, 'radius_m', near_radius,
      'message', 'You are ' || round(d) || ' m from ' || near_name || ' (allowed office radius ' || near_radius || ' m).');
  end if;

  if p_accuracy_m > near_limit then
    suspicious := true; reasons := array_append(reasons, 'accuracy_above_limit');
  end if;
  if d > near_radius * 0.95 then
    suspicious := true; reasons := array_append(reasons, 'near_boundary');
  end if;
  if array_length(reasons, 1) > 0 then reason := array_to_string(reasons, ','); end if;

  return jsonb_build_object('ok', true, 'result', 'inside', 'distance_m', round(d, 1),
    'accuracy_m', round(p_accuracy_m), 'office_id', near_id, 'office_name', near_name,
    'radius_m', near_radius, 'accuracy_limit_m', near_limit, 'accuracy_max_m', near_max,
    'max_accuracy_m', near_limit, 'suspicious', suspicious, 'reason', reason);
end;
$$;

-- Replace company_save_office with per-office accuracy settings (old named calls keep working via defaults)
drop function if exists public.company_save_office(uuid, uuid, text, numeric, numeric, integer, boolean);
create or replace function public.company_save_office(
  p_company uuid, p_id uuid default null, p_name text default null,
  p_lat numeric default null, p_lng numeric default null, p_radius_m integer default 200,
  p_active boolean default true, p_accuracy_limit_m integer default null, p_accuracy_max_m integer default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.office_locations%rowtype;
  lim integer := coalesce(p_accuracy_limit_m, 150);
  mx integer := coalesce(p_accuracy_max_m, 250);
begin
  perform private.dk_require(p_company, 'attendance.settings.manage');
  if p_name is null or length(btrim(p_name)) < 1 then raise exception 'Office name is required.'; end if;
  if p_lat is null or p_lat < -90 or p_lat > 90 then raise exception 'Latitude must be between -90 and 90.'; end if;
  if p_lng is null or p_lng < -180 or p_lng > 180 then raise exception 'Longitude must be between -180 and 180.'; end if;
  if coalesce(p_radius_m, 200) < 1 or p_radius_m > 5000 then raise exception 'Radius must be between 1 and 5000 m.'; end if;
  if lim < 10 or lim > 2500 then raise exception 'Accuracy limit must be between 10 and 2500 m.'; end if;
  if mx < lim or mx > 5000 then raise exception 'Maximum accuracy must be at least the accuracy limit and at most 5000 m.'; end if;
  if p_id is null then
    insert into public.office_locations (company_id, name, latitude, longitude, radius_m, active, accuracy_limit_m, accuracy_max_m, created_by, updated_by)
    values (p_company, btrim(p_name), p_lat, p_lng, coalesce(p_radius_m,200), coalesce(p_active,true), lim, mx, auth.uid(), auth.uid())
    returning * into v;
  else
    update public.office_locations
      set name = btrim(p_name), latitude = p_lat, longitude = p_lng,
          radius_m = coalesce(p_radius_m,200), active = coalesce(p_active,true),
          accuracy_limit_m = lim, accuracy_max_m = mx, updated_by = auth.uid(), updated_at = now()
    where id = p_id and company_id = p_company returning * into v;
    if not found then raise exception 'Office location not found.'; end if;
  end if;
  perform private.dk_audit(p_company, 'office_saved', 'office_locations', v.id,
    jsonb_build_object('name', v.name, 'latitude', v.latitude, 'longitude', v.longitude,
      'radius_m', v.radius_m, 'accuracy_limit_m', v.accuracy_limit_m, 'accuracy_max_m', v.accuracy_max_m));
  return jsonb_build_object('id', v.id, 'name', v.name, 'latitude', v.latitude, 'longitude', v.longitude,
    'radius_m', v.radius_m, 'accuracy_limit_m', v.accuracy_limit_m, 'accuracy_max_m', v.accuracy_max_m, 'active', v.active);
end;
$$;
grant execute on function public.company_save_office(uuid, uuid, text, numeric, numeric, integer, boolean, integer, integer) to authenticated;

create or replace function public.company_list_offices(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', o.id, 'name', o.name, 'latitude', o.latitude, 'longitude', o.longitude,
      'radius_m', o.radius_m, 'accuracy_limit_m', o.accuracy_limit_m, 'accuracy_max_m', o.accuracy_max_m,
      'active', o.active,
      'assigned_count', (select count(*) from public.employee_office_assignments a where a.office_id = o.id),
      'updated_at', o.updated_at
    ) order by o.active desc, o.name), '[]'::jsonb)
    from public.office_locations o where o.company_id = p_company
  );
end;
$$;
grant execute on function public.company_list_offices(uuid) to authenticated;

create or replace function public.my_attendance_geo_status(p_company uuid, p_date date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  d date; tz text := private.dk_company_tz(p_company);
  req boolean; bypass text; offs jsonb; lim int; mx int;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  d := coalesce(p_date, (now() at time zone tz)::date);
  req := private.dk_geo_required(p_company, auth.uid());
  bypass := private.dk_geo_bypass(p_company, auth.uid(), d);
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', ol.id, 'name', ol.name, 'latitude', ol.latitude, 'longitude', ol.longitude,
    'radius_m', ol.radius_m, 'accuracy_limit_m', ol.accuracy_limit_m, 'accuracy_max_m', ol.accuracy_max_m
  ) order by ol.name), '[]'::jsonb),
    coalesce(min(ol.accuracy_limit_m), 150), coalesce(max(ol.accuracy_max_m), 250)
  into offs, lim, mx
  from public.employee_office_assignments a
  join public.office_locations ol on ol.id = a.office_id
  where a.company_id = p_company and a.user_id = auth.uid() and ol.active;
  return jsonb_build_object(
    'date', d, 'geolocation_required', req, 'bypass', bypass,
    'skip_location', (not req) or bypass is not null,
    'accuracy_limit_m', lim, 'accuracy_max_m', mx, 'max_accuracy_m', lim,
    'offices', offs, 'timezone', tz
  );
end;
$$;
grant execute on function public.my_attendance_geo_status(uuid, date) to authenticated;

-- Manual punch request (employee -> manager approval). Stores attempted time/location.
create or replace function public.request_manual_punch(
  p_company uuid, p_punch_type text, p_attempted_at timestamptz,
  p_lat numeric default null, p_lng numeric default null, p_accuracy_m numeric default null,
  p_reason text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid; v_date date; v_sess uuid; v_open public.attendance_sessions%rowtype;
  v_tz text := private.dk_company_tz(p_company);
  v_dist numeric := null; v_result text := 'no_location'; v_office text := null;
  o record; d numeric; near_d numeric := null;
begin
  perform private.dk_require(p_company, 'attendance.request');
  if p_punch_type not in ('in','out') then raise exception 'Punch type must be in or out.'; end if;
  if p_attempted_at is null then raise exception 'Attempted time is required.'; end if;
  if p_attempted_at > now() + interval '5 minutes' then raise exception 'Attempted time cannot be in the future.'; end if;
  if p_attempted_at < now() - interval '48 hours' then raise exception 'Manual punch can only be requested for the last 48 hours.'; end if;

  if p_punch_type = 'out' then
    select * into v_open from public.attendance_sessions
    where company_id = p_company and user_id = auth.uid() and clock_out_at is null
    order by clock_in_at desc limit 1;
    if found then v_sess := v_open.id; v_date := v_open.work_date; end if;
  end if;
  if v_date is null then v_date := (p_attempted_at at time zone v_tz)::date; end if;

  if p_lat is not null and p_lng is not null and p_accuracy_m is not null
     and p_lat between -90 and 90 and p_lng between -180 and 180 then
    for o in
      select ol.name, ol.latitude, ol.longitude, ol.radius_m, ol.accuracy_max_m
      from public.employee_office_assignments a join public.office_locations ol on ol.id = a.office_id
      where a.company_id = p_company and a.user_id = auth.uid() and ol.active
    loop
      d := private.dk_haversine_m(p_lat, p_lng, o.latitude, o.longitude);
      if near_d is null or d < near_d then near_d := d; v_office := o.name;
        v_result := case when p_accuracy_m > o.accuracy_max_m then 'low_accuracy'
                          when d > o.radius_m then 'outside_radius' else 'inside' end;
      end if;
    end loop;
    if near_d is not null then v_dist := round(near_d::numeric, 1); end if;
  end if;

  insert into public.attendance_corrections
    (company_id, user_id, session_id, work_date, requested_in_at, requested_out_at, reason, status,
     attempted_at, attempted_lat, attempted_lng, attempted_accuracy_m, attempted_distance_m, attempted_result)
  values
    (p_company, auth.uid(), v_sess, v_date,
     case when p_punch_type = 'in' then p_attempted_at else null end,
     case when p_punch_type = 'out' then p_attempted_at else null end,
     coalesce(nullif(btrim(p_reason), ''), 'Manual punch requested after location check failed'),
     'pending', p_attempted_at,
     case when p_lat between -90 and 90 then p_lat else null end,
     case when p_lng between -180 and 180 then p_lng else null end,
     p_accuracy_m, v_dist, v_result)
  returning id into v_id;
  perform private.dk_audit(p_company, 'manual_punch_requested', 'attendance_corrections', v_id,
    jsonb_build_object('punch_type', p_punch_type, 'attempted_at', p_attempted_at, 'result', v_result,
                       'distance_m', v_dist, 'accuracy_m', p_accuracy_m, 'office', v_office));
  return jsonb_build_object('id', v_id, 'status', 'pending', 'work_date', v_date,
    'attempted_result', v_result, 'attempted_distance_m', v_dist, 'office_name', v_office);
end;
$$;
grant execute on function public.request_manual_punch(uuid, text, timestamptz, numeric, numeric, numeric, text) to authenticated;

commit;
