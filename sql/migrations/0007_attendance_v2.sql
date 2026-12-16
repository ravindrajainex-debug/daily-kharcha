-- Daily Kharcha — migration 0007: Attendance v2 (shifts, sessions, WFH, corrections)
--
-- Additive and reversible (see 0007_attendance_v2.down.sql).
-- Live data in public.attendance_records is preserved untouched; new features
-- use attendance_sessions. All timestamps are stored in UTC; the company
-- timezone (default Asia/Kolkata) is used for work_date and display maths.
-- Writes go through SECURITY DEFINER RPCs; direct table writes are revoked.

begin;

-- ---------------------------------------------------------------------------
-- Company timezone + role helpers
-- ---------------------------------------------------------------------------
alter table public.companies
  add column if not exists timezone text not null default 'Asia/Kolkata';

create or replace function private.dk_audit(
  p_company uuid,
  p_action text,
  p_table text default null,
  p_entity uuid default null,
  p_detail jsonb default '{}'::jsonb
) returns void
language sql security definer set search_path = '' as $$
  insert into public.company_audit_logs (company_id, actor_id, action, entity_table, entity_id, detail)
  values (p_company, auth.uid(), p_action, p_table, p_entity, coalesce(p_detail, '{}'::jsonb));
$$;

create or replace function private.dk_has_role(
  p_company uuid,
  p_roles text[],
  p_user uuid default auth.uid()
) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
    from public.company_memberships m
    left join public.company_roles r on r.id = m.role_id and r.active
    where m.company_id = p_company
      and m.user_id = p_user
      and m.status = 'active'
      and (
        lower(m.role) = any(p_roles)
        or (r.id is not null and lower(r.role_key) = any(p_roles))
      )
  );
$$;

create or replace function private.dk_is_member(p_company uuid, p_user uuid default auth.uid())
returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.company_memberships m
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active'
  );
$$;

create or replace function private.dk_is_hr(p_company uuid, p_user uuid default auth.uid())
returns boolean
language sql stable security definer set search_path = '' as $$
  select private.dk_has_role(p_company,
    array['company_owner','owner','company_admin','admin','hr_admin','hr'], p_user);
$$;

create or replace function private.dk_is_finance(p_company uuid, p_user uuid default auth.uid())
returns boolean
language sql stable security definer set search_path = '' as $$
  select private.dk_is_hr(p_company, p_user)
      or private.dk_has_role(p_company, array['finance_admin','finance','accounts'], p_user);
$$;

create or replace function private.dk_is_manager(p_company uuid, p_user uuid default auth.uid())
returns boolean
language sql stable security definer set search_path = '' as $$
  select private.dk_is_finance(p_company, p_user)
      or private.dk_has_role(p_company,
        array['manager','team_leader','team_lead','department_head','director',
              'managing_director','vice_president','senior_manager','deputy_manager'], p_user);
$$;

create or replace function private.dk_is_platform(p_user uuid default auth.uid())
returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
    where p.id = p_user
      and (coalesce(p.is_platform_admin, false)
           or coalesce(p.platform_role, '') in ('owner','super_admin','platform_admin'))
  );
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.company_shifts (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 60),
  start_time time not null,
  end_time time not null,
  break_minutes integer not null default 0 check (break_minutes >= 0),
  required_minutes integer not null default 480 check (required_minutes > 0 and required_minutes <= 1440),
  grace_minutes integer not null default 10 check (grace_minutes >= 0 and grace_minutes <= 120),
  weekly_offs smallint[] not null default '{0}'::smallint[],
  effective_from date not null default current_date,
  effective_to date,
  is_default boolean not null default false,
  is_active boolean not null default true,
  created_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from)
);
create unique index if not exists company_shifts_one_default_uidx
  on public.company_shifts(company_id) where is_default and is_active;
create index if not exists company_shifts_company_idx on public.company_shifts(company_id, is_active);

create table if not exists public.company_shift_assignments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  shift_id uuid not null references public.company_shifts(id) on delete restrict,
  effective_from date not null default current_date,
  effective_to date,
  created_by uuid,
  created_at timestamptz not null default now(),
  check (effective_to is null or effective_to >= effective_from)
);
create index if not exists company_shift_assignments_user_idx
  on public.company_shift_assignments(company_id, user_id, effective_from desc);

create table if not exists public.attendance_sessions (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  work_date date not null,
  shift_id uuid references public.company_shifts(id) on delete set null,
  clock_in_at timestamptz not null default now(),
  clock_out_at timestamptz,
  clock_in_source text not null default 'web' check (clock_in_source in ('web','manual','correction')),
  notes text,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (clock_out_at is null or clock_out_at >= clock_in_at)
);
create unique index if not exists attendance_sessions_one_open_uidx
  on public.attendance_sessions(company_id, user_id) where clock_out_at is null;
create index if not exists attendance_sessions_user_day_idx
  on public.attendance_sessions(company_id, user_id, work_date);

create table if not exists public.attendance_corrections (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  session_id uuid references public.attendance_sessions(id) on delete set null,
  work_date date not null,
  requested_in_at timestamptz,
  requested_out_at timestamptz,
  reason text not null check (length(btrim(reason)) between 3 and 1000),
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (requested_in_at is not null or requested_out_at is not null),
  check (requested_in_at is null or requested_out_at is null or requested_out_at >= requested_in_at)
);
create index if not exists attendance_corrections_user_idx
  on public.attendance_corrections(company_id, user_id, created_at desc);

create table if not exists public.attendance_requests (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  request_type text not null default 'wfh' check (request_type in ('wfh')),
  start_date date not null,
  end_date date not null,
  reason text not null check (length(btrim(reason)) between 3 and 1000),
  status text not null default 'pending' check (status in ('pending','approved','rejected','cancelled')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_date >= start_date)
);
create index if not exists attendance_requests_user_idx
  on public.attendance_requests(company_id, user_id, start_date desc);

-- ---------------------------------------------------------------------------
-- Timezone / shift resolution helpers
-- ---------------------------------------------------------------------------
create or replace function private.dk_company_tz(p_company uuid)
returns text
language sql stable security definer set search_path = '' as $$
  select coalesce((select c.timezone from public.companies c where c.id = p_company), 'Asia/Kolkata');
$$;

create or replace function private.dk_shift_bounds(
  p_company uuid, p_date date, p_start time, p_end time)
returns table (start_at timestamptz, end_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  s timestamptz;
  e timestamptz;
begin
  s := ((p_date + p_start)::timestamp at time zone tz);
  if p_end <= p_start then
    e := (((p_date + 1) + p_end)::timestamp at time zone tz);
  else
    e := ((p_date + p_end)::timestamp at time zone tz);
  end if;
  return query select s, e;
end;
$$;

create or replace function private.dk_resolve_shift(
  p_company uuid, p_user uuid, p_date date)
returns setof public.company_shifts
language plpgsql stable security definer set search_path = '' as $$
declare v public.company_shifts%rowtype;
begin
  select s.* into v
  from public.company_shift_assignments a
  join public.company_shifts s on s.id = a.shift_id
  where a.company_id = p_company and a.user_id = p_user
    and s.is_active
    and a.effective_from <= p_date
    and (a.effective_to is null or a.effective_to >= p_date)
  order by a.effective_from desc
  limit 1;
  if found then return next v; return; end if;

  select s.* into v
  from public.company_shifts s
  where s.company_id = p_company and s.is_active
    and s.is_default
    and s.effective_from <= p_date
    and (s.effective_to is null or s.effective_to >= p_date)
  order by s.effective_from desc
  limit 1;
  if found then return next v; return; end if;

  select s.* into v
  from public.company_shifts s
  where s.company_id = p_company and s.is_active
    and s.effective_from <= p_date
    and (s.effective_to is null or s.effective_to >= p_date)
  order by s.effective_from desc
  limit 1;
  if found then return next v; return; end if;

  return;
end;
$$;

-- Resolve which shift (and anchor work_date) covers a clock-in timestamp.
-- Handles overnight shifts by checking yesterday first.
create or replace function private.dk_clock_anchor(
  p_company uuid, p_user uuid, p_at timestamptz)
returns table (shift_id uuid, work_date date, start_at timestamptz, end_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  local_date date := (p_at at time zone tz)::date;
  v public.company_shifts%rowtype;
  s_start timestamptz;
  s_end timestamptz;
begin
  -- Yesterday (overnight shift already in progress)
  select * into v from private.dk_resolve_shift(p_company, p_user, local_date - 1) limit 1;
  if found then
    select sb.start_at, sb.end_at into s_start, s_end
    from private.dk_shift_bounds(p_company, local_date - 1, v.start_time, v.end_time) sb;
    if p_at >= s_start and p_at <= s_end then
      return query select v.id, local_date - 1, s_start, s_end;
      return;
    end if;
  end if;

  -- Today's assigned/default shift (allow early clock-in before start)
  select * into v from private.dk_resolve_shift(p_company, p_user, local_date) limit 1;
  if found then
    select sb.start_at, sb.end_at into s_start, s_end
    from private.dk_shift_bounds(p_company, local_date, v.start_time, v.end_time) sb;
    return query select v.id, local_date, s_start, s_end;
    return;
  end if;

  return query select null::uuid, local_date, null::timestamptz, null::timestamptz;
end;
$$;

-- Core day calculation: used by day, history and stats RPCs.
create or replace function private.dk_day_json(
  p_company uuid, p_user uuid, p_date date)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  v public.company_shifts%rowtype;
  has_shift boolean := false;
  sessions jsonb;
  sess_count int := 0;
  open_count int := 0;
  first_in timestamptz;
  last_out timestamptz;
  eff_min int := 0;
  gross_min int := 0;
  brk_min int := 0;
  on_time boolean := null;
  is_weekly_off boolean := false;
  is_holiday boolean := false;
  is_leave boolean := false;
  is_wfh boolean := false;
  day_status text;
  req_min int := 0;
  grace_min int := 10;
  start_at timestamptz;
  end_at timestamptz;
  now_ts timestamptz := now();
begin
  select * into v from private.dk_resolve_shift(p_company, p_user, p_date) limit 1;
  if found then
    has_shift := true;
    req_min := v.required_minutes;
    grace_min := v.grace_minutes;
    select sb.start_at, sb.end_at into start_at, end_at
    from private.dk_shift_bounds(p_company, p_date, v.start_time, v.end_time) sb;
    is_weekly_off := extract(dow from p_date)::int = any(v.weekly_offs::int[]);
  else
    select exists (
      select 1 from public.company_attendance_settings s
      where s.company_id = p_company
        and extract(dow from p_date)::smallint = any(coalesce(s.weekly_off_days, '{}'::smallint[]))
    ) into is_weekly_off;
  end if;

  select exists (
    select 1 from public.company_holidays h
    where h.company_id = p_company and h.holiday_date = p_date
  ) into is_holiday;

  select exists (
    select 1 from public.employee_leave_requests l
    where l.company_id = p_company and l.employee_id = p_user
      and l.status = 'approved' and p_date between l.start_date and l.end_date
  ) into is_leave;

  select exists (
    select 1 from public.attendance_requests r
    where r.company_id = p_company and r.user_id = p_user
      and r.request_type = 'wfh' and r.status = 'approved'
      and p_date between r.start_date and r.end_date
  ) into is_wfh;

  select count(*),
         count(*) filter (where clock_out_at is null),
         min(clock_in_at),
         max(coalesce(clock_out_at, now_ts)),
         coalesce(sum(greatest(0, floor(extract(epoch from (coalesce(clock_out_at, now_ts) - clock_in_at)) / 60))::int), 0),
         coalesce(jsonb_agg(jsonb_build_object(
           'id', id,
           'clock_in_at', clock_in_at,
           'clock_out_at', clock_out_at,
           'open', clock_out_at is null,
           'worked_minutes', greatest(0, floor(extract(epoch from (coalesce(clock_out_at, now_ts) - clock_in_at)) / 60))::int
         ) order by clock_in_at), '[]'::jsonb)
  into sess_count, open_count, first_in, last_out, eff_min, sessions
  from public.attendance_sessions s
  where s.company_id = p_company and s.user_id = p_user and s.work_date = p_date;

  if sess_count > 0 and first_in is not null and last_out is not null then
    gross_min := greatest(0, floor(extract(epoch from (last_out - first_in)) / 60)::int);
    brk_min := greatest(0, gross_min - eff_min);
    if has_shift and start_at is not null then
      on_time := first_in <= (start_at + make_interval(mins => grace_min));
    end if;
  end if;

  if open_count > 0 then
    if has_shift and end_at is not null then
      if now_ts > end_at + interval '12 hours' then day_status := 'missed_clock_out';
      else day_status := 'working'; end if;
    else
      if now_ts > ((p_date + 1)::timestamp at time zone tz) + interval '12 hours' then day_status := 'missed_clock_out';
      else day_status := 'working'; end if;
    end if;
  elsif sess_count > 0 then
    if on_time is false then day_status := 'late'; else day_status := 'present'; end if;
  elsif is_wfh then day_status := 'wfh';
  elsif is_leave then day_status := 'leave';
  elsif is_holiday then day_status := 'holiday';
  elsif is_weekly_off then day_status := 'weekly_off';
  else day_status := 'absent';
  end if;

  return jsonb_build_object(
    'date', p_date,
    'weekday', to_char(p_date, 'Dy'),
    'shift_id', case when has_shift then v.id else null end,
    'shift_name', case when has_shift then v.name else null end,
    'shift_start', case when has_shift then to_char(v.start_time, 'HH24:MI') else null end,
    'shift_end', case when has_shift then to_char(v.end_time, 'HH24:MI') else null end,
    'shift_break_minutes', case when has_shift then v.break_minutes else 0 end,
    'required_minutes', req_min,
    'grace_minutes', grace_min,
    'worked_minutes', eff_min,
    'gross_minutes', gross_min,
    'break_minutes', brk_min,
    'open_sessions', open_count,
    'session_count', sess_count,
    'first_in', first_in,
    'last_out', case when open_count > 0 then null else last_out end,
    'on_time', on_time,
    'is_weekly_off', is_weekly_off,
    'is_holiday', is_holiday,
    'is_leave', is_leave,
    'is_wfh', is_wfh,
    'status', day_status,
    'sessions', sessions
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Employee RPCs
-- ---------------------------------------------------------------------------
create or replace function public.my_shift(p_company uuid, p_date date default null)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  d date;
  v public.company_shifts%rowtype;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  d := coalesce(p_date, (now() at time zone private.dk_company_tz(p_company))::date);
  select * into v from private.dk_resolve_shift(p_company, auth.uid(), d) limit 1;
  return jsonb_build_object(
    'date', d,
    'timezone', private.dk_company_tz(p_company),
    'shift_id', v.id,
    'name', v.name,
    'start_time', case when v.id is not null then to_char(v.start_time, 'HH24:MI') else null end,
    'end_time', case when v.id is not null then to_char(v.end_time, 'HH24:MI') else null end,
    'break_minutes', v.break_minutes,
    'required_minutes', v.required_minutes,
    'grace_minutes', v.grace_minutes,
    'weekly_offs', to_jsonb(v.weekly_offs),
    'effective_from', v.effective_from,
    'effective_to', v.effective_to,
    'is_default', v.is_default
  );
end;
$$;

create or replace function public.my_attendance_day(p_company uuid, p_date date default null)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  local_today date := (now() at time zone tz)::date;
  d date;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  d := coalesce(p_date, local_today);
  return private.dk_day_json(p_company, auth.uid(), d) || jsonb_build_object(
    'server_now', now(),
    'today', local_today,
    'timezone', tz
  );
end;
$$;

create or replace function public.my_attendance_history(p_company uuid, p_from date, p_to date)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  start_d date;
  end_d date;
  out_arr jsonb;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  start_d := least(p_from, p_to);
  end_d := greatest(p_from, p_to);
  if end_d > start_d + 400 then end_d := start_d + 400; end if;
  select coalesce(jsonb_agg(private.dk_day_json(p_company, auth.uid(), d::date) order by d), '[]'::jsonb)
  into out_arr
  from generate_series(start_d, end_d, interval '1 day') d;
  return jsonb_build_object('from', start_d, 'to', end_d, 'days', out_arr);
end;
$$;

create or replace function public.my_attendance_stats(p_company uuid, p_month date default null)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  month_start date;
  month_end date;
  my_avg numeric := 0;
  my_ontime numeric := null;
  days_worked int := 0;
  days_late int := 0;
  team_avg numeric := 0;
  my_team uuid;
  my_dept uuid;
  scoped_count int := 0;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  month_start := date_trunc('month', coalesce(p_month, (now() at time zone tz)::date))::date;
  month_end := (month_start + interval '1 month - 1 day')::date;

  with daily as (
    select s.work_date,
           sum(floor(extract(epoch from (coalesce(s.clock_out_at, now()) - s.clock_in_at)) / 60))::numeric as mins,
           min(s.clock_in_at) as first_in
    from public.attendance_sessions s
    where s.company_id = p_company and s.user_id = auth.uid()
      and s.work_date between month_start and month_end
    group by s.work_date
  )
  select coalesce(avg(mins), 0), count(*)
  into my_avg, days_worked
  from daily;

  with daily as (
    select s.work_date,
           min(s.clock_in_at) as first_in
    from public.attendance_sessions s
    where s.company_id = p_company and s.user_id = auth.uid()
      and s.work_date between month_start and month_end
    group by s.work_date
  ), bounds as (
    select d.first_in,
      (select b.start_at + make_interval(mins => sh.grace_minutes)
       from private.dk_resolve_shift(p_company, auth.uid(), d.work_date) sh,
            private.dk_shift_bounds(p_company, d.work_date, sh.start_time, sh.end_time) b
       limit 1) as limit_at
    from daily d
  )
  select case when count(*) > 0
              then round(100.0 * sum(case when (limit_at is null or first_in <= limit_at) then 1 else 0 end) / count(*), 1)
              else null end
  into my_ontime
  from bounds;

  select e.team_id, e.department_id into my_team, my_dept
  from public.company_employees e
  where e.company_id = p_company and e.user_id = auth.uid()
  limit 1;

  with scope as (
    select ce.user_id from public.company_employees ce
    where ce.company_id = p_company
      and (
        (my_team is not null and ce.team_id = my_team)
        or (my_team is null and my_dept is not null and ce.department_id = my_dept)
        or (my_team is null and my_dept is null)
      )
  ), daily as (
    select s.user_id, s.work_date,
           sum(floor(extract(epoch from (coalesce(s.clock_out_at, now()) - s.clock_in_at)) / 60))::numeric as mins
    from public.attendance_sessions s
    where s.company_id = p_company
      and s.work_date between month_start and month_end
      and s.user_id in (select user_id from scope)
    group by s.user_id, s.work_date
  )
  select coalesce(round(avg(mins), 0), 0), count(*)
  into team_avg, scoped_count
  from daily;

  if scoped_count = 0 then
    select coalesce(round(avg(mins), 0), 0) into team_avg from (
      select s.user_id, s.work_date,
             sum(floor(extract(epoch from (coalesce(s.clock_out_at, now()) - s.clock_in_at)) / 60))::numeric as mins
      from public.attendance_sessions s
      where s.company_id = p_company and s.work_date between month_start and month_end
      group by s.user_id, s.work_date
    ) all_daily;
  end if;

  return jsonb_build_object(
    'month', to_char(month_start, 'YYYY-MM'),
    'my_avg_minutes', round(my_avg, 0),
    'team_avg_minutes', round(team_avg, 0),
    'on_time_percent', my_ontime,
    'days_worked', days_worked
  );
end;
$$;

create or replace function public.attendance_clock_in(p_company uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  anchor record;
  v_id uuid;
  v_now timestamptz := now();
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if exists (select 1 from public.attendance_sessions where company_id = p_company and user_id = auth.uid() and clock_out_at is null) then
    raise exception 'You already have an open session. Clock out first.';
  end if;
  select * into anchor from private.dk_clock_anchor(p_company, auth.uid(), v_now);
  insert into public.attendance_sessions (company_id, user_id, work_date, shift_id, clock_in_at, created_by, updated_by)
  values (p_company, auth.uid(), anchor.work_date, anchor.shift_id, v_now, auth.uid(), auth.uid())
  returning id into v_id;
  perform private.dk_audit(p_company, 'attendance_clock_in', 'attendance_sessions', v_id, jsonb_build_object('work_date', anchor.work_date));
  return private.dk_day_json(p_company, auth.uid(), anchor.work_date) || jsonb_build_object('server_now', now(), 'timezone', private.dk_company_tz(p_company));
end;
$$;

create or replace function public.attendance_clock_out(p_session_id uuid default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  s public.attendance_sessions%rowtype;
  v_now timestamptz := now();
begin
  select * into s from public.attendance_sessions
  where company_id in (select company_id from public.company_memberships where user_id = auth.uid() and status = 'active')
    and user_id = auth.uid()
    and clock_out_at is null
    and (p_session_id is null or id = p_session_id)
  order by clock_in_at desc limit 1;
  if not found then raise exception 'No open attendance session found.'; end if;
  update public.attendance_sessions
    set clock_out_at = greatest(v_now, clock_in_at), updated_by = auth.uid(), updated_at = now()
  where id = s.id;
  perform private.dk_audit(s.company_id, 'attendance_clock_out', 'attendance_sessions', s.id, jsonb_build_object('work_date', s.work_date));
  return private.dk_day_json(s.company_id, auth.uid(), s.work_date) || jsonb_build_object('server_now', now(), 'timezone', private.dk_company_tz(s.company_id));
end;
$$;

-- ---------------------------------------------------------------------------
-- WFH requests
-- ---------------------------------------------------------------------------
create or replace function public.apply_wfh(
  p_company uuid, p_start date, p_end date, p_reason text)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if p_start is null or p_end is null or p_end < p_start then raise exception 'Choose a valid WFH date range.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then raise exception 'Please enter a reason for WFH.'; end if;
  if exists (select 1 from public.attendance_requests r where r.company_id = p_company and r.user_id = auth.uid()
             and r.request_type = 'wfh' and r.status in ('pending','approved')
             and daterange(r.start_date, r.end_date, '[]') && daterange(p_start, p_end, '[]')) then
    raise exception 'An overlapping WFH request already exists for these dates.';
  end if;
  insert into public.attendance_requests (company_id, user_id, request_type, start_date, end_date, reason)
  values (p_company, auth.uid(), 'wfh', p_start, p_end, btrim(p_reason))
  returning id into v_id;
  perform private.dk_audit(p_company, 'wfh_applied', 'attendance_requests', v_id, jsonb_build_object('start_date', p_start, 'end_date', p_end));
  return jsonb_build_object('id', v_id, 'status', 'pending');
end;
$$;

create or replace function public.cancel_attendance_request(p_request_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.attendance_requests%rowtype;
begin
  select * into r from public.attendance_requests where id = p_request_id for update;
  if not found then raise exception 'Request not found.'; end if;
  if r.user_id <> auth.uid() or r.status <> 'pending' then raise exception 'Only your pending request can be cancelled.' using errcode = '42501'; end if;
  update public.attendance_requests set status = 'cancelled', updated_at = now() where id = r.id;
  perform private.dk_audit(r.company_id, 'attendance_request_cancelled', 'attendance_requests', r.id, '{}'::jsonb);
  return jsonb_build_object('id', r.id, 'status', 'cancelled');
end;
$$;

create or replace function public.review_attendance_request(
  p_request_id uuid, p_approve boolean, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare r public.attendance_requests%rowtype;
begin
  select * into r from public.attendance_requests where id = p_request_id for update;
  if not found then raise exception 'Request not found.'; end if;
  if r.user_id = auth.uid() then raise exception 'You cannot approve your own request.' using errcode = '42501'; end if;
  if not private.dk_is_manager(r.company_id) then raise exception 'Only managers can review WFH requests.' using errcode = '42501'; end if;
  if r.status <> 'pending' then raise exception 'Request is already processed.'; end if;
  update public.attendance_requests
    set status = case when p_approve then 'approved' else 'rejected' end,
        reviewed_by = auth.uid(), reviewed_at = now(), review_note = p_note, updated_at = now()
  where id = r.id;
  perform private.dk_audit(r.company_id, case when p_approve then 'wfh_approved' else 'wfh_rejected' end,
    'attendance_requests', r.id, jsonb_build_object('note', p_note));
  return jsonb_build_object('id', r.id, 'status', case when p_approve then 'approved' else 'rejected' end);
end;
$$;

-- ---------------------------------------------------------------------------
-- Missed-punch corrections
-- ---------------------------------------------------------------------------
create or replace function public.request_attendance_correction(
  p_company uuid,
  p_session_id uuid default null,
  p_work_date date default null,
  p_requested_in_at timestamptz default null,
  p_requested_out_at timestamptz default null,
  p_reason text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  v_sess public.attendance_sessions%rowtype;
  v_date date := p_work_date;
  v_in timestamptz := p_requested_in_at;
  v_out timestamptz := p_requested_out_at;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if p_session_id is not null then
    select * into v_sess from public.attendance_sessions where id = p_session_id;
    if not found or v_sess.company_id <> p_company or v_sess.user_id <> auth.uid() then
      raise exception 'Attendance session not found.' using errcode = '42501';
    end if;
    v_date := v_sess.work_date;
    v_in := coalesce(v_in, v_sess.clock_in_at);
    v_out := coalesce(v_out, v_sess.clock_out_at);
  end if;
  if v_date is null then
    v_date := (now() at time zone private.dk_company_tz(p_company))::date;
  end if;
  if v_in is null and v_out is null then raise exception 'Provide a corrected in or out time.'; end if;
  if length(btrim(coalesce(p_reason, ''))) < 3 then raise exception 'Please enter a reason.'; end if;
  if v_in is not null and v_out is not null and v_out < v_in then raise exception 'Out time cannot be before in time.'; end if;
  insert into public.attendance_corrections
    (company_id, user_id, session_id, work_date, requested_in_at, requested_out_at, reason)
  values (p_company, auth.uid(), p_session_id, v_date, v_in, v_out, btrim(p_reason))
  returning id into v_id;
  perform private.dk_audit(p_company, 'attendance_correction_requested', 'attendance_corrections', v_id, jsonb_build_object('work_date', v_date));
  return jsonb_build_object('id', v_id, 'status', 'pending');
end;
$$;

create or replace function public.review_attendance_correction(
  p_correction_id uuid, p_approve boolean, p_note text default null)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  c public.attendance_corrections%rowtype;
  s public.attendance_sessions%rowtype;
  v_id uuid;
begin
  select * into c from public.attendance_corrections where id = p_correction_id for update;
  if not found then raise exception 'Correction request not found.'; end if;
  if c.user_id = auth.uid() then raise exception 'You cannot approve your own correction.' using errcode = '42501'; end if;
  if not private.dk_is_manager(c.company_id) then raise exception 'Only managers can review corrections.' using errcode = '42501'; end if;
  if c.status <> 'pending' then raise exception 'Correction is already processed.'; end if;

  if p_approve then
    if c.session_id is not null then
      select * into s from public.attendance_sessions where id = c.session_id for update;
      update public.attendance_sessions
        set clock_in_at = coalesce(c.requested_in_at, clock_in_at),
            clock_out_at = coalesce(c.requested_out_at, clock_out_at),
            clock_in_source = 'correction', updated_by = auth.uid(), updated_at = now()
      where id = s.id;
      v_id := s.id;
    else
      insert into public.attendance_sessions (company_id, user_id, work_date, clock_in_at, clock_out_at, clock_in_source, created_by, updated_by)
      values (c.company_id, c.user_id, c.work_date,
              coalesce(c.requested_in_at, c.requested_out_at),
              c.requested_out_at,
              'correction', auth.uid(), auth.uid())
      returning id into v_id;
      update public.attendance_corrections set session_id = v_id where id = c.id;
    end if;
  end if;

  update public.attendance_corrections
    set status = case when p_approve then 'approved' else 'rejected' end,
        reviewed_by = auth.uid(), reviewed_at = now(), review_note = p_note, updated_at = now()
  where id = c.id;
  perform private.dk_audit(c.company_id, case when p_approve then 'attendance_correction_approved' else 'attendance_correction_rejected' end,
    'attendance_corrections', c.id, jsonb_build_object('note', p_note, 'session_id', v_id));
  return jsonb_build_object('id', c.id, 'status', case when p_approve then 'approved' else 'rejected' end);
end;
$$;

create or replace function public.cancel_attendance_correction(p_correction_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare c public.attendance_corrections%rowtype;
begin
  select * into c from public.attendance_corrections where id = p_correction_id for update;
  if not found then raise exception 'Correction request not found.'; end if;
  if c.user_id <> auth.uid() or c.status <> 'pending' then raise exception 'Only your pending correction can be cancelled.' using errcode = '42501'; end if;
  update public.attendance_corrections set status = 'cancelled', updated_at = now() where id = c.id;
  return jsonb_build_object('id', c.id, 'status', 'cancelled');
end;
$$;

-- ---------------------------------------------------------------------------
-- HR shift management
-- ---------------------------------------------------------------------------
create or replace function public.company_save_shift(
  p_company uuid,
  p_id uuid default null,
  p_name text default null,
  p_start_time time default null,
  p_end_time time default null,
  p_break_minutes integer default 0,
  p_required_minutes integer default 480,
  p_grace_minutes integer default 10,
  p_weekly_offs smallint[] default '{0}',
  p_effective_from date default current_date,
  p_effective_to date default null,
  p_is_default boolean default false)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v public.company_shifts%rowtype;
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can manage shifts.' using errcode = '42501'; end if;
  if p_name is null or length(btrim(p_name)) < 1 then raise exception 'Shift name is required.'; end if;
  if p_start_time is null or p_end_time is null then raise exception 'Shift start and end time are required.'; end if;
  if p_required_minutes is null or p_required_minutes <= 0 or p_required_minutes > 1440 then raise exception 'Required minutes must be between 1 and 1440.'; end if;
  if p_break_minutes < 0 or p_grace_minutes < 0 then raise exception 'Break and grace must not be negative.'; end if;
  if p_effective_to is not null and p_effective_to < coalesce(p_effective_from, current_date) then raise exception 'Effective end must not be before start.'; end if;

  if p_is_default then
    update public.company_shifts set is_default = false, updated_at = now()
    where company_id = p_company and is_default and (p_id is null or id <> p_id);
  end if;

  if p_id is null then
    insert into public.company_shifts
      (company_id, name, start_time, end_time, break_minutes, required_minutes, grace_minutes,
       weekly_offs, effective_from, effective_to, is_default, created_by)
    values
      (p_company, btrim(p_name), p_start_time, p_end_time, coalesce(p_break_minutes,0), p_required_minutes,
       coalesce(p_grace_minutes,10), coalesce(p_weekly_offs, '{0}'::smallint[]),
       coalesce(p_effective_from, current_date), p_effective_to, coalesce(p_is_default,false), auth.uid())
    returning * into v;
  else
    update public.company_shifts
      set name = btrim(p_name), start_time = p_start_time, end_time = p_end_time,
          break_minutes = coalesce(p_break_minutes,0), required_minutes = p_required_minutes,
          grace_minutes = coalesce(p_grace_minutes,10), weekly_offs = coalesce(p_weekly_offs, '{0}'::smallint[]),
          effective_from = coalesce(p_effective_from, current_date), effective_to = p_effective_to,
          is_default = coalesce(p_is_default,false), updated_at = now()
    where id = p_id and company_id = p_company
    returning * into v;
    if not found then raise exception 'Shift not found.'; end if;
  end if;
  perform private.dk_audit(p_company, 'shift_saved', 'company_shifts', v.id, jsonb_build_object('name', v.name));
  return to_jsonb(v);
end;
$$;

create or replace function public.company_list_shifts(p_company uuid)
returns jsonb
language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(to_jsonb(s) order by s.is_default desc, s.name), '[]'::jsonb)
  from public.company_shifts s
  where s.company_id = p_company
    and (private.dk_is_hr(p_company) or private.dk_is_manager(p_company) or private.dk_is_member(p_company));
$$;

create or replace function public.company_delete_shift(p_shift_id uuid)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare s public.company_shifts%rowtype;
begin
  select * into s from public.company_shifts where id = p_shift_id;
  if not found then raise exception 'Shift not found.'; end if;
  if not private.dk_is_hr(s.company_id) then raise exception 'Only HR/Admin can disable shifts.' using errcode = '42501'; end if;
  update public.company_shifts set is_active = false, is_default = false, updated_at = now() where id = s.id;
  perform private.dk_audit(s.company_id, 'shift_disabled', 'company_shifts', s.id, jsonb_build_object('name', s.name));
  return jsonb_build_object('id', s.id, 'is_active', false);
end;
$$;

create or replace function public.company_assign_shift(
  p_company uuid, p_user uuid, p_shift_id uuid, p_effective_from date default current_date)
returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_id uuid;
  s public.company_shifts%rowtype;
  d date := coalesce(p_effective_from, current_date);
begin
  if not private.dk_is_hr(p_company) then raise exception 'Only HR/Admin can assign shifts.' using errcode = '42501'; end if;
  if not private.dk_is_member(p_company, p_user) then raise exception 'Employee is not an active member of this company.'; end if;
  select * into s from public.company_shifts where id = p_shift_id and company_id = p_company and is_active;
  if not found then raise exception 'Shift not found or inactive.'; end if;
  -- Close any future-open assignment starting before the new effective date
  update public.company_shift_assignments
    set effective_to = d - 1
  where company_id = p_company and user_id = p_user and (effective_to is null or effective_to >= d)
    and effective_from <= d;
  insert into public.company_shift_assignments (company_id, user_id, shift_id, effective_from, created_by)
  values (p_company, p_user, p_shift_id, d, auth.uid())
  returning id into v_id;
  perform private.dk_audit(p_company, 'shift_assigned', 'company_shift_assignments', v_id,
    jsonb_build_object('user_id', p_user, 'shift_id', p_shift_id, 'effective_from', d));
  return jsonb_build_object('id', v_id, 'user_id', p_user, 'shift_id', p_shift_id, 'effective_from', d);
end;
$$;

-- ---------------------------------------------------------------------------
-- Dashboard helper: colleague search (name / designation / department only)
-- ---------------------------------------------------------------------------
create or replace function public.dashboard_colleague_search(p_company uuid, p_query text default '')
returns table (user_id uuid, full_name text, designation text, department text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  return query
  select p.id, coalesce(p.full_name, ''), coalesce(p.designation, ''), coalesce(d.name, '')
  from public.company_memberships m
  join public.profiles p on p.id = m.user_id
  left join public.company_employees e on e.company_id = m.company_id and e.user_id = m.user_id
  left join public.company_departments d on d.id = e.department_id
  where m.company_id = p_company and m.status = 'active'
    and coalesce(p.account_status, 'active') = 'active'
    and (
      coalesce(btrim(p_query), '') = ''
      or p.full_name ilike '%' || btrim(p_query) || '%'
      or coalesce(p.designation, '') ilike '%' || btrim(p_query) || '%'
      or coalesce(d.name, '') ilike '%' || btrim(p_query) || '%'
    )
  order by p.full_name
  limit 10;
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS & grants (reads only; all writes through RPCs)
-- ---------------------------------------------------------------------------
alter table public.company_shifts enable row level security;
alter table public.company_shift_assignments enable row level security;
alter table public.attendance_sessions enable row level security;
alter table public.attendance_corrections enable row level security;
alter table public.attendance_requests enable row level security;

drop policy if exists company_shifts_select on public.company_shifts;
create policy company_shifts_select on public.company_shifts for select to authenticated
  using (private.dk_is_member(company_id));

drop policy if exists company_shift_assignments_select on public.company_shift_assignments;
create policy company_shift_assignments_select on public.company_shift_assignments for select to authenticated
  using (user_id = auth.uid() or private.dk_is_hr(company_id));

drop policy if exists attendance_sessions_select on public.attendance_sessions;
create policy attendance_sessions_select on public.attendance_sessions for select to authenticated
  using (user_id = auth.uid() or private.dk_is_manager(company_id));

drop policy if exists attendance_corrections_select on public.attendance_corrections;
create policy attendance_corrections_select on public.attendance_corrections for select to authenticated
  using (user_id = auth.uid() or private.dk_is_manager(company_id));

drop policy if exists attendance_requests_select on public.attendance_requests;
create policy attendance_requests_select on public.attendance_requests for select to authenticated
  using (user_id = auth.uid() or private.dk_is_manager(company_id));

revoke insert, update, delete on public.company_shifts from authenticated, anon;
revoke insert, update, delete on public.company_shift_assignments from authenticated, anon;
revoke insert, update, delete on public.attendance_sessions from authenticated, anon;
revoke insert, update, delete on public.attendance_corrections from authenticated, anon;
revoke insert, update, delete on public.attendance_requests from authenticated, anon;
grant select on public.company_shifts, public.company_shift_assignments, public.attendance_sessions,
  public.attendance_corrections, public.attendance_requests to authenticated;

grant execute on function public.my_shift(uuid, date) to authenticated;
grant execute on function public.my_attendance_day(uuid, date) to authenticated;
grant execute on function public.my_attendance_history(uuid, date, date) to authenticated;
grant execute on function public.my_attendance_stats(uuid, date) to authenticated;
grant execute on function public.attendance_clock_in(uuid) to authenticated;
grant execute on function public.attendance_clock_out(uuid) to authenticated;
grant execute on function public.apply_wfh(uuid, date, date, text) to authenticated;
grant execute on function public.cancel_attendance_request(uuid) to authenticated;
grant execute on function public.review_attendance_request(uuid, boolean, text) to authenticated;
grant execute on function public.request_attendance_correction(uuid, uuid, date, timestamptz, timestamptz, text) to authenticated;
grant execute on function public.review_attendance_correction(uuid, boolean, text) to authenticated;
grant execute on function public.cancel_attendance_correction(uuid) to authenticated;
grant execute on function public.company_save_shift(uuid, uuid, text, time, time, integer, integer, integer, smallint[], date, date, boolean) to authenticated;
grant execute on function public.company_list_shifts(uuid) to authenticated;
grant execute on function public.company_delete_shift(uuid) to authenticated;
grant execute on function public.company_assign_shift(uuid, uuid, uuid, date) to authenticated;
grant execute on function public.dashboard_colleague_search(uuid, text) to authenticated;

commit;
