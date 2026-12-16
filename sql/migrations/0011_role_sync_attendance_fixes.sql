-- Daily Kharcha — migration 0011: central permissions, platform-user isolation,
-- viewer read-only, manager/finance stage separation, attendance status &
-- joining-date correctness, and team attendance RPCs.
-- Additive where possible; wraps existing RPCs via *_impl without changing data.
-- Rollback notes in 0011_role_sync_attendance_fixes.down.sql.

begin;

-- ---------------------------------------------------------------------------
-- 1. Central permission helpers
-- ---------------------------------------------------------------------------
create or replace function private.dk_is_platform_user(p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.profiles p
    where p.id = p_user
      and (coalesce(p.is_platform_admin, false) or coalesce(p.platform_role, '') <> '')
  );
$$;

create or replace function private.dk_role_keys(p_company uuid, p_user uuid default auth.uid())
returns setof text language sql stable security definer set search_path = '' as $$
  select distinct x from (
    select lower(m.role) as x from public.company_memberships m
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active'
    union
    select lower(r.role_key) as x from public.company_memberships m
    join public.company_roles r on r.id = m.role_id and r.active
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active'
  ) s where x is not null and x <> '';
$$;

create or replace function private.dk_is_viewer_only(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.company_memberships m
                 where m.company_id = p_company and m.user_id = p_user and m.status = 'active')
     and not exists (
       select 1 from public.company_memberships m
       left join public.company_roles r on r.id = m.role_id and r.active
       where m.company_id = p_company and m.user_id = p_user and m.status = 'active'
         and (lower(m.role) <> 'viewer' or lower(coalesce(r.role_key, m.role)) <> 'viewer')
     );
$$;

create or replace function private.dk_can(p_company uuid, p_perm text, p_user uuid default auth.uid())
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  hr constant text[] := array['company_owner','owner','company_admin','admin','hr_admin','hr'];
  fin constant text[] := array['company_owner','owner','company_admin','admin','hr_admin','hr','finance_admin','finance','accounts'];
  mgr constant text[] := array['manager','team_leader','team_lead','department_head','director','managing_director','vice_president','senior_manager','deputy_manager'];
begin
  if not private.dk_is_member(p_company, p_user) then return false; end if;
  if p_perm in ('attendance.view.own','finance.self.view','organization.view','employee.view','report.view') then
    return true;
  end if;
  if private.dk_is_viewer_only(p_company, p_user) then return false; end if;
  if p_perm in ('attendance.clock','attendance.request','expense.create','leave.apply','finance.advance.request') then
    return true;
  end if;
  if p_perm = 'attendance.settings.manage' then return private.dk_has_role(p_company, hr, p_user); end if;
  if p_perm in ('attendance.approve','attendance.team.view') then
    return private.dk_has_role(p_company, mgr, p_user) or private.dk_has_role(p_company, hr, p_user);
  end if;
  if p_perm in ('finance.salary.manage','finance.compensation.manage','finance.advance.approve_finance',
                'finance.advance.pay','finance.advance.ledger','finance.policy.manage') then
    return private.dk_has_role(p_company, fin, p_user);
  end if;
  if p_perm = 'finance.advance.approve_manager' then
    return private.dk_has_role(p_company, mgr, p_user) or private.dk_has_role(p_company, hr, p_user);
  end if;
  return false;
end;
$$;

create or replace function private.dk_require(p_company uuid, p_perm text, p_user uuid default auth.uid())
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_can(p_company, p_perm, p_user) then
    raise exception 'Permission denied: %', p_perm using errcode = '42501';
  end if;
end;
$$;

create or replace function private.dk_assert_not_platform(p_user uuid)
returns void language plpgsql stable security definer set search_path = '' as $$
begin
  if p_user is not null and private.dk_is_platform_user(p_user) then
    raise exception 'Platform accounts are managed by Platform Admin and are not visible to company HR.' using errcode = '42501';
  end if;
end;
$$;

-- Can the caller review this employee's attendance/management request?
create or replace function private.dk_can_review_user(p_company uuid, p_target uuid, p_user uuid default auth.uid())
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare
  hr constant text[] := array['company_owner','owner','company_admin','admin','hr_admin','hr'];
  me_team uuid; me_dept uuid; t_team uuid; t_dept uuid; t_lead uuid; t_report uuid;
begin
  if not private.dk_can(p_company, 'attendance.approve', p_user) then return false; end if;
  if private.dk_has_role(p_company, hr, p_user) then return true; end if;
  select e.team_id, e.department_id into me_team, me_dept
  from public.company_employees e where e.company_id = p_company and e.user_id = p_user limit 1;
  select e.team_id, e.department_id, e.team_lead_user_id, e.reporting_to_user_id
  into t_team, t_dept, t_lead, t_report
  from public.company_employees e where e.company_id = p_company and e.user_id = p_target limit 1;
  if t_lead = p_user or t_report = p_user then return true; end if;
  if private.dk_has_role(p_company, array['department_head'], p_user) then
    return me_dept is not null and t_dept = me_dept;
  end if;
  if me_team is not null then return t_team = me_team; end if;
  if me_dept is not null then return t_dept = me_dept; end if;
  return true;
end;
$$;

create or replace function public.my_permission_context(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  keys constant text[] := array[
    'attendance.view.own','attendance.clock','attendance.request','attendance.team.view',
    'attendance.approve','attendance.settings.manage','finance.self.view','finance.salary.manage',
    'finance.compensation.manage','finance.advance.request','finance.advance.approve_manager',
    'finance.advance.approve_finance','finance.advance.pay','finance.advance.ledger',
    'finance.policy.manage','expense.create','leave.apply'];
  perms jsonb := '[]'::jsonb;
  k text;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  foreach k in array keys loop
    if private.dk_can(p_company, k) then perms := perms || to_jsonb(k); end if;
  end loop;
  return jsonb_build_object(
    'company_id', p_company,
    'user_id', auth.uid(),
    'role_keys', (select coalesce(jsonb_agg(x), '[]'::jsonb) from private.dk_role_keys(p_company) x),
    'permissions', perms,
    'is_platform', private.dk_is_platform_user(auth.uid()),
    'is_viewer_only', private.dk_is_viewer_only(p_company),
    'platform_role', (select platform_role from public.profiles where id = auth.uid())
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Platform-user isolation from company HR-facing lists (wrapped outputs)
-- ---------------------------------------------------------------------------
create or replace function private.dk_filter_platform_rows(p_rows jsonb)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(jsonb_agg(e), '[]'::jsonb)
  from jsonb_array_elements(coalesce(p_rows, '[]'::jsonb)) e
  where not private.dk_is_platform_user(coalesce((e->>'user_id')::uuid, (e->>'requester_id')::uuid));
$$;

-- Wrap geolocation settings
alter function public.company_list_geolocation_settings(uuid) rename to dk_impl_geo_settings;
revoke all on function public.dk_impl_geo_settings(uuid) from public, authenticated, anon;
create or replace function public.company_list_geolocation_settings(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'attendance.settings.manage');
  return private.dk_filter_platform_rows(public.dk_impl_geo_settings(p_company));
end;
$$;
grant execute on function public.company_list_geolocation_settings(uuid) to authenticated;

-- Wrap office assignments list
alter function public.company_list_office_assignments(uuid) rename to dk_impl_office_assign;
revoke all on function public.dk_impl_office_assign(uuid) from public, authenticated, anon;
create or replace function public.company_list_office_assignments(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'attendance.settings.manage');
  return private.dk_filter_platform_rows(public.dk_impl_office_assign(p_company));
end;
$$;
grant execute on function public.company_list_office_assignments(uuid) to authenticated;

-- Wrap compensation list + masked bank list
alter function public.company_compensation_list(uuid) rename to dk_impl_comp_list;
revoke all on function public.dk_impl_comp_list(uuid) from public, authenticated, anon;
create or replace function public.company_compensation_list(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'finance.compensation.manage');
  return private.dk_filter_platform_rows(public.dk_impl_comp_list(p_company));
end;
$$;
grant execute on function public.company_compensation_list(uuid) to authenticated;

alter function public.company_bank_details_masked(uuid) rename to dk_impl_bank_masked;
revoke all on function public.dk_impl_bank_masked(uuid) from public, authenticated, anon;
create or replace function public.company_bank_details_masked(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'finance.compensation.manage');
  return private.dk_filter_platform_rows(public.dk_impl_bank_masked(p_company));
end;
$$;
grant execute on function public.company_bank_details_masked(uuid) to authenticated;

-- Replace legacy employee directory with platform-filtered definer version
create or replace function public.company_employee_directory(p_company_id uuid)
returns table (id uuid, full_name text, designation text)
language sql stable security definer set search_path = '' as $$
  select p.id, p.full_name, p.designation
  from public.company_memberships m
  join public.profiles p on p.id = m.user_id
  where private.dk_is_member(p_company_id)
    and m.company_id = p_company_id and m.status = 'active'
    and not private.dk_is_platform_user(p.id)
  order by p.full_name;
$$;
grant execute on function public.company_employee_directory(uuid) to authenticated;

create or replace function public.company_org_directory(p_company uuid)
returns table(employee_id uuid, user_id uuid, full_name text, email text, employee_code text,
  department text, designation text, team text, reporting_to_user_id uuid,
  reporting_to_name text, team_lead_name text, employment_status text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Company access denied' using errcode = '42501'; end if;
  return query
  select e.id, e.user_id, coalesce(e.full_name, p.full_name, e.email), e.email, e.employee_code,
         d.name, g.name, t.name, e.reporting_to_user_id,
         coalesce(mp.full_name, mu.email), coalesce(tp.full_name, tu.email), e.employment_status
  from public.company_employees e
  left join public.profiles p on p.id = e.user_id
  left join public.company_departments d on d.id = e.department_id
  left join public.company_designations g on g.id = e.designation_id
  left join public.company_teams t on t.id = e.team_id
  left join public.profiles mp on mp.id = e.reporting_to_user_id
  left join auth.users mu on mu.id = e.reporting_to_user_id
  left join public.profiles tp on tp.id = e.team_lead_user_id
  left join auth.users tu on tu.id = e.team_lead_user_id
  where e.company_id = p_company
    and not private.dk_is_platform_user(e.user_id)
  order by coalesce(d.name, ''), coalesce(e.full_name, e.email);
end;
$$;
grant execute on function public.company_org_directory(uuid) to authenticated;

-- Colleague search excludes platform accounts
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
    and not private.dk_is_platform_user(p.id)
    and (coalesce(btrim(p_query), '') = ''
      or p.full_name ilike '%' || btrim(p_query) || '%'
      or coalesce(p.designation, '') ilike '%' || btrim(p_query) || '%'
      or coalesce(d.name, '') ilike '%' || btrim(p_query) || '%')
  order by p.full_name limit 10;
end;
$$;
grant execute on function public.dashboard_colleague_search(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Permission + target wrappers for write RPCs
-- ---------------------------------------------------------------------------
-- Viewer blocks on employee self-service writes
alter function public.attendance_clock_in(uuid, numeric, numeric, numeric) rename to dk_impl_clock_in;
revoke all on function public.dk_impl_clock_in(uuid, numeric, numeric, numeric) from public, authenticated, anon;
create or replace function public.attendance_clock_in(p_company uuid, p_lat numeric default null, p_lng numeric default null, p_accuracy_m numeric default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'attendance.clock');
  return public.dk_impl_clock_in(p_company, p_lat, p_lng, p_accuracy_m);
end; $$;
grant execute on function public.attendance_clock_in(uuid, numeric, numeric, numeric) to authenticated;

alter function public.attendance_clock_out(uuid, numeric, numeric, numeric) rename to dk_impl_clock_out;
revoke all on function public.dk_impl_clock_out(uuid, numeric, numeric, numeric) from public, authenticated, anon;
create or replace function public.attendance_clock_out(p_session_id uuid default null, p_lat numeric default null, p_lng numeric default null, p_accuracy_m numeric default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select company_id into cid from public.attendance_sessions where id = p_session_id limit 1;
  if cid is null then
    select company_id into cid from public.attendance_sessions where user_id = auth.uid() and clock_out_at is null order by clock_in_at desc limit 1;
  end if;
  if cid is not null then perform private.dk_require(cid, 'attendance.clock'); end if;
  return public.dk_impl_clock_out(p_session_id, p_lat, p_lng, p_accuracy_m);
end; $$;
grant execute on function public.attendance_clock_out(uuid, numeric, numeric, numeric) to authenticated;

alter function public.apply_wfh(uuid, date, date, text) rename to dk_impl_apply_wfh;
revoke all on function public.dk_impl_apply_wfh(uuid, date, date, text) from public, authenticated, anon;
create or replace function public.apply_wfh(p_company uuid, p_start date, p_end date, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform private.dk_require(p_company,'attendance.request'); return public.dk_impl_apply_wfh(p_company,p_start,p_end,p_reason); end; $$;
grant execute on function public.apply_wfh(uuid, date, date, text) to authenticated;

alter function public.apply_on_duty(uuid, date, date, text) rename to dk_impl_apply_on_duty;
revoke all on function public.dk_impl_apply_on_duty(uuid, date, date, text) from public, authenticated, anon;
create or replace function public.apply_on_duty(p_company uuid, p_start date, p_end date, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform private.dk_require(p_company,'attendance.request'); return public.dk_impl_apply_on_duty(p_company,p_start,p_end,p_reason); end; $$;
grant execute on function public.apply_on_duty(uuid, date, date, text) to authenticated;

alter function public.apply_partial_day(uuid, date, time, time, text) rename to dk_impl_apply_partial_day;
revoke all on function public.dk_impl_apply_partial_day(uuid, date, time, time, text) from public, authenticated, anon;
create or replace function public.apply_partial_day(p_company uuid, p_date date, p_from_time time, p_to_time time, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform private.dk_require(p_company,'attendance.request'); return public.dk_impl_apply_partial_day(p_company,p_date,p_from_time,p_to_time,p_reason); end; $$;
grant execute on function public.apply_partial_day(uuid, date, time, time, text) to authenticated;

alter function public.apply_shift_swap(uuid, date, uuid, text) rename to dk_impl_apply_shift_swap;
revoke all on function public.dk_impl_apply_shift_swap(uuid, date, uuid, text) from public, authenticated, anon;
create or replace function public.apply_shift_swap(p_company uuid, p_date date, p_requested_shift_id uuid, p_reason text)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform private.dk_require(p_company,'attendance.request'); return public.dk_impl_apply_shift_swap(p_company,p_date,p_requested_shift_id,p_reason); end; $$;
grant execute on function public.apply_shift_swap(uuid, date, uuid, text) to authenticated;

alter function public.request_attendance_correction(uuid, uuid, date, timestamptz, timestamptz, text) rename to dk_impl_req_corr;
revoke all on function public.dk_impl_req_corr(uuid, uuid, date, timestamptz, timestamptz, text) from public, authenticated, anon;
create or replace function public.request_attendance_correction(p_company uuid, p_session_id uuid default null, p_work_date date default null, p_requested_in_at timestamptz default null, p_requested_out_at timestamptz default null, p_reason text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform private.dk_require(p_company,'attendance.request'); return public.dk_impl_req_corr(p_company,p_session_id,p_work_date,p_requested_in_at,p_requested_out_at,p_reason); end; $$;
grant execute on function public.request_attendance_correction(uuid, uuid, date, timestamptz, timestamptz, text) to authenticated;

-- Attendance approvals: manager permission (Finance excluded) + team scope
alter function public.review_attendance_request(uuid, boolean, text) rename to dk_impl_review_req;
revoke all on function public.dk_impl_review_req(uuid, boolean, text) from public, authenticated, anon;
create or replace function public.review_attendance_request(p_request_id uuid, p_approve boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid; target uuid;
begin
  select company_id, user_id into cid, target from public.attendance_requests where id = p_request_id;
  if cid is not null then
    perform private.dk_require(cid, 'attendance.approve');
    if not private.dk_can_review_user(cid, target) then raise exception 'Not allowed to review requests outside your team.' using errcode = '42501'; end if;
  end if;
  return public.dk_impl_review_req(p_request_id, p_approve, p_note);
end; $$;
grant execute on function public.review_attendance_request(uuid, boolean, text) to authenticated;

alter function public.review_attendance_correction(uuid, boolean, text) rename to dk_impl_review_corr;
revoke all on function public.dk_impl_review_corr(uuid, boolean, text) from public, authenticated, anon;
create or replace function public.review_attendance_correction(p_correction_id uuid, p_approve boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid; target uuid;
begin
  select company_id, user_id into cid, target from public.attendance_corrections where id = p_correction_id;
  if cid is not null then
    perform private.dk_require(cid, 'attendance.approve');
    if not private.dk_can_review_user(cid, target) then raise exception 'Not allowed to review corrections outside your team.' using errcode = '42501'; end if;
  end if;
  return public.dk_impl_review_corr(p_correction_id, p_approve, p_note);
end; $$;
grant execute on function public.review_attendance_correction(uuid, boolean, text) to authenticated;

-- Advance writes: viewer blocked, manager stage separated from Finance + team scoped
alter function public.advance_save_draft(uuid, uuid, numeric, text, date, text) rename to dk_impl_adv_save;
revoke all on function public.dk_impl_adv_save(uuid, uuid, numeric, text, date, text) from public, authenticated, anon;
create or replace function public.advance_save_draft(p_company uuid, p_id uuid default null, p_amount numeric default null, p_purpose text default null, p_needed_date date default null, p_attachment_path text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin perform private.dk_require(p_company,'finance.advance.request'); return public.dk_impl_adv_save(p_company,p_id,p_amount,p_purpose,p_needed_date,p_attachment_path); end; $$;
grant execute on function public.advance_save_draft(uuid, uuid, numeric, text, date, text) to authenticated;

alter function public.advance_submit(uuid) rename to dk_impl_adv_submit;
revoke all on function public.dk_impl_adv_submit(uuid) from public, authenticated, anon;
create or replace function public.advance_submit(p_advance_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select company_id into cid from public.advance_requests where id = p_advance_id;
  if cid is not null then perform private.dk_require(cid,'finance.advance.request'); end if;
  return public.dk_impl_adv_submit(p_advance_id);
end; $$;
grant execute on function public.advance_submit(uuid) to authenticated;

alter function public.advance_cancel(uuid) rename to dk_impl_adv_cancel;
revoke all on function public.dk_impl_adv_cancel(uuid) from public, authenticated, anon;
create or replace function public.advance_cancel(p_advance_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select company_id into cid from public.advance_requests where id = p_advance_id;
  if cid is not null then perform private.dk_require(cid,'finance.advance.request'); end if;
  return public.dk_impl_adv_cancel(p_advance_id);
end; $$;
grant execute on function public.advance_cancel(uuid) to authenticated;

alter function public.advance_submit_settlement(uuid, numeric, numeric, numeric, text, jsonb) rename to dk_impl_adv_settle;
revoke all on function public.dk_impl_adv_settle(uuid, numeric, numeric, numeric, text, jsonb) from public, authenticated, anon;
create or replace function public.advance_submit_settlement(p_advance_id uuid, p_bills_total numeric, p_balance_returned numeric default 0, p_balance_reimbursed numeric default 0, p_notes text default null, p_bill_paths jsonb default '[]'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select company_id into cid from public.advance_requests where id = p_advance_id;
  if cid is not null then perform private.dk_require(cid,'finance.advance.request'); end if;
  return public.dk_impl_adv_settle(p_advance_id,p_bills_total,p_balance_returned,p_balance_reimbursed,p_notes,p_bill_paths);
end; $$;
grant execute on function public.advance_submit_settlement(uuid, numeric, numeric, numeric, text, jsonb) to authenticated;

alter function public.advance_manager_review(uuid, boolean, text) rename to dk_impl_adv_mgr;
revoke all on function public.dk_impl_adv_mgr(uuid, boolean, text) from public, authenticated, anon;
create or replace function public.advance_manager_review(p_advance_id uuid, p_approve boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid; target uuid;
begin
  select company_id, requester_id into cid, target from public.advance_requests where id = p_advance_id;
  if cid is not null then
    perform private.dk_require(cid, 'finance.advance.approve_manager');
    if not private.dk_is_platform_user(target) and not private.dk_can_review_user(cid, target) then
      raise exception 'Not allowed to review advances outside your team.' using errcode = '42501';
    end if;
  end if;
  return public.dk_impl_adv_mgr(p_advance_id, p_approve, p_note);
end; $$;
grant execute on function public.advance_manager_review(uuid, boolean, text) to authenticated;

-- Filter platform requesters out of finance/manager advance lists
alter function public.advance_ledger(uuid) rename to dk_impl_adv_ledger;
revoke all on function public.dk_impl_adv_ledger(uuid) from public, authenticated, anon;
create or replace function public.advance_ledger(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'finance.advance.ledger');
  return (select coalesce(jsonb_agg(e), '[]'::jsonb) from jsonb_array_elements(public.dk_impl_adv_ledger(p_company)) e
          where not private.dk_is_platform_user((e->>'requester_id')::uuid));
end; $$;
grant execute on function public.advance_ledger(uuid) to authenticated;

alter function public.advance_pending_approvals(uuid) rename to dk_impl_adv_pending_appr;
revoke all on function public.dk_impl_adv_pending_appr(uuid) from public, authenticated, anon;
create or replace function public.advance_pending_approvals(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not (private.dk_can(p_company,'finance.advance.approve_manager') or private.dk_can(p_company,'finance.advance.ledger')) then
    raise exception 'Permission denied: finance.advance' using errcode = '42501';
  end if;
  return (select coalesce(jsonb_agg(
      e || jsonb_build_object(
        'is_self', (e->>'requester_id')::uuid = auth.uid(),
        'can_manager_review', (e->>'status' = 'submitted' and private.dk_can(p_company,'finance.advance.approve_manager')
                               and (e->>'requester_id')::uuid <> auth.uid()),
        'can_finance_review', (e->>'status' = 'manager_approved' and private.dk_can(p_company,'finance.advance.approve_finance')
                               and (e->>'requester_id')::uuid <> auth.uid()),
        'can_mark_paid', (e->>'status' = 'finance_approved' and private.dk_can(p_company,'finance.advance.pay')
                          and (e->>'requester_id')::uuid <> auth.uid()),
        'can_close_settlement', (e->>'status' = 'settlement_submitted' and private.dk_can(p_company,'finance.advance.approve_finance')
                                 and (e->>'requester_id')::uuid <> auth.uid())
      ) order by e->>'created_at' desc), '[]'::jsonb)
    from jsonb_array_elements(public.dk_impl_adv_pending_appr(p_company)) e
    where not private.dk_is_platform_user((e->>'requester_id')::uuid));
end; $$;
grant execute on function public.advance_pending_approvals(uuid) to authenticated;

-- Finance role separation for remaining finance-only actions
alter function public.advance_policy_save(uuid, numeric, integer, integer) rename to dk_impl_adv_policy;
revoke all on function public.dk_impl_adv_policy(uuid, numeric, integer, integer) from public, authenticated, anon;
create or replace function public.advance_policy_save(p_company uuid, p_max_advance_amount numeric, p_max_open_advances integer, p_settlement_due_days integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company, 'finance.policy.manage');
  return public.dk_impl_adv_policy(p_company, p_max_advance_amount, p_max_open_advances, p_settlement_due_days);
end; $$;
grant execute on function public.advance_policy_save(uuid, numeric, integer, integer) to authenticated;

-- Target platform rejection wrappers
alter function public.company_assign_shift(uuid, uuid, uuid, date) rename to dk_impl_assign_shift;
revoke all on function public.dk_impl_assign_shift(uuid, uuid, uuid, date) from public, authenticated, anon;
create or replace function public.company_assign_shift(p_company uuid, p_user uuid, p_shift_id uuid, p_effective_from date default current_date)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company,'attendance.settings.manage');
  perform private.dk_assert_not_platform(p_user);
  return public.dk_impl_assign_shift(p_company, p_user, p_shift_id, p_effective_from);
end; $$;
grant execute on function public.company_assign_shift(uuid, uuid, uuid, date) to authenticated;

alter function public.company_assign_office(uuid, uuid, uuid, boolean) rename to dk_impl_assign_office;
revoke all on function public.dk_impl_assign_office(uuid, uuid, uuid, boolean) from public, authenticated, anon;
create or replace function public.company_assign_office(p_company uuid, p_user uuid, p_office_id uuid, p_assign boolean default true)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company,'attendance.settings.manage');
  perform private.dk_assert_not_platform(p_user);
  return public.dk_impl_assign_office(p_company, p_user, p_office_id, p_assign);
end; $$;
grant execute on function public.company_assign_office(uuid, uuid, uuid, boolean) to authenticated;

alter function public.company_set_geolocation_required(uuid, uuid, boolean, uuid[]) rename to dk_impl_set_geo_req;
revoke all on function public.dk_impl_set_geo_req(uuid, uuid, boolean, uuid[]) from public, authenticated, anon;
create or replace function public.company_set_geolocation_required(p_company uuid, p_user uuid default null, p_required boolean default true, p_user_ids uuid[] default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare u uuid;
begin
  perform private.dk_require(p_company,'attendance.settings.manage');
  if p_user is not null then perform private.dk_assert_not_platform(p_user); end if;
  if p_user_ids is not null then foreach u in array p_user_ids loop perform private.dk_assert_not_platform(u); end loop; end if;
  return public.dk_impl_set_geo_req(p_company, p_user, p_required, p_user_ids);
end; $$;
grant execute on function public.company_set_geolocation_required(uuid, uuid, boolean, uuid[]) to authenticated;

alter function public.company_save_compensation(uuid, uuid, date, numeric, numeric, numeric, numeric, numeric, numeric, numeric, text) rename to dk_impl_save_comp;
revoke all on function public.dk_impl_save_comp(uuid, uuid, date, numeric, numeric, numeric, numeric, numeric, numeric, numeric, text) from public, authenticated, anon;
create or replace function public.company_save_compensation(p_company uuid, p_user uuid, p_effective_from date default current_date, p_basic numeric default 0, p_hra numeric default 0, p_conveyance numeric default 0, p_special_allowance numeric default 0, p_other_allowance numeric default 0, p_monthly_gross numeric default 0, p_annual_ctc numeric default null, p_notes text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  perform private.dk_require(p_company,'finance.compensation.manage');
  perform private.dk_assert_not_platform(p_user);
  return public.dk_impl_save_comp(p_company,p_user,p_effective_from,p_basic,p_hra,p_conveyance,p_special_allowance,p_other_allowance,p_monthly_gross,p_annual_ctc,p_notes);
end; $$;
grant execute on function public.company_save_compensation(uuid, uuid, date, numeric, numeric, numeric, numeric, numeric, numeric, numeric, text) to authenticated;

alter function public.company_save_bank_details(uuid, text, text, text, text, text, uuid) rename to dk_impl_save_bank;
revoke all on function public.dk_impl_save_bank(uuid, text, text, text, text, text, uuid) from public, authenticated, anon;
create or replace function public.company_save_bank_details(p_company uuid, p_pan text default null, p_bank_account text default null, p_ifsc text default null, p_bank_name text default null, p_account_holder text default null, p_user uuid default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare target uuid := coalesce(p_user, auth.uid());
begin
  if target <> auth.uid() then
    perform private.dk_require(p_company,'finance.compensation.manage');
    perform private.dk_assert_not_platform(target);
  end if;
  return public.dk_impl_save_bank(p_company,p_pan,p_bank_account,p_ifsc,p_bank_name,p_account_holder,p_user);
end; $$;
grant execute on function public.company_save_bank_details(uuid, text, text, text, text, text, uuid) to authenticated;

-- Finance salary RPC permission checks
alter function public.company_save_salary_meta(uuid, numeric, numeric, numeric, date, date, jsonb, text, boolean) rename to dk_impl_save_salary_meta;
revoke all on function public.dk_impl_save_salary_meta(uuid, numeric, numeric, numeric, date, date, jsonb, text, boolean) from public, authenticated, anon;
create or replace function public.company_save_salary_meta(p_slip_id uuid, p_working_days numeric default null, p_lop_days numeric default null, p_paid_days numeric default null, p_pay_cycle_start date default null, p_pay_cycle_end date default null, p_statutory jsonb default null, p_payment_status text default null, p_mark_paid boolean default false)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare cid uuid;
begin
  select company_id into cid from public.salary_slips where id = p_slip_id;
  if cid is not null then perform private.dk_require(cid,'finance.salary.manage'); end if;
  return public.dk_impl_save_salary_meta(p_slip_id,p_working_days,p_lop_days,p_paid_days,p_pay_cycle_start,p_pay_cycle_end,p_statutory,p_payment_status,p_mark_paid);
end; $$;
grant execute on function public.company_save_salary_meta(uuid, numeric, numeric, numeric, date, date, jsonb, text, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Viewer read-only on legacy direct-write tables (restrictive RLS)
-- ---------------------------------------------------------------------------
drop policy if exists viewer_no_expense_writes_insert on public.expenses;
create policy viewer_no_expense_writes_insert on public.expenses as restrictive for insert to authenticated
  with check (not private.dk_is_viewer_only(company_id, auth.uid()));
drop policy if exists viewer_no_expense_writes_update on public.expenses;
create policy viewer_no_expense_writes_update on public.expenses as restrictive for update to authenticated
  using (not private.dk_is_viewer_only(company_id, auth.uid())) with check (not private.dk_is_viewer_only(company_id, auth.uid()));
drop policy if exists viewer_no_expense_writes_delete on public.expenses;
create policy viewer_no_expense_writes_delete on public.expenses as restrictive for delete to authenticated
  using (not private.dk_is_viewer_only(company_id, auth.uid()));
drop policy if exists viewer_no_leave_writes_insert on public.employee_leave_requests;
create policy viewer_no_leave_writes_insert on public.employee_leave_requests as restrictive for insert to authenticated
  with check (not private.dk_is_viewer_only(company_id, auth.uid()));
drop policy if exists viewer_no_leave_writes_update on public.employee_leave_requests;
create policy viewer_no_leave_writes_update on public.employee_leave_requests as restrictive for update to authenticated
  using (not private.dk_is_viewer_only(company_id, auth.uid())) with check (not private.dk_is_viewer_only(company_id, auth.uid()));

-- ---------------------------------------------------------------------------
-- 5. Attendance day status v2 (no-shift, upcoming, join-date, today logic)
-- ---------------------------------------------------------------------------
create or replace function private.dk_employee_joining_date(p_company uuid, p_user uuid)
returns date language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select e.joining_date from public.company_employees e where e.company_id = p_company and e.user_id = p_user limit 1),
    (select (p.created_at at time zone private.dk_company_tz(p_company))::date from public.profiles p where p.id = p_user limit 1),
    '1900-01-01'::date);
$$;

create or replace function private.dk_day_json_v2(p_company uuid, p_user uuid, p_date date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  tz text := private.dk_company_tz(p_company);
  local_today date := (now() at time zone tz)::date;
  join_d date := private.dk_employee_joining_date(p_company, p_user);
  v public.company_shifts%rowtype;
  has_shift boolean := false;
  sessions jsonb; sess_count int := 0; open_count int := 0;
  first_in timestamptz; last_out timestamptz; eff_min int := 0; gross_min int := 0; brk_min int := 0;
  on_time boolean := null; is_weekly_off boolean := false; is_holiday boolean := false;
  is_leave boolean := false; is_wfh boolean := false; is_onduty boolean := false;
  day_status text; req_min int := 0; grace_min int := 10;
  start_at timestamptz; end_at timestamptz; now_ts timestamptz := now();
begin
  if p_date < join_d then
    return jsonb_build_object('date', p_date, 'hidden', true, 'status', 'pre_joining',
      'required_minutes', 0, 'worked_minutes', 0, 'gross_minutes', 0, 'break_minutes', 0,
      'sessions', '[]'::jsonb, 'session_count', 0, 'open_sessions', 0);
  end if;

  select * into v from private.dk_resolve_shift(p_company, p_user, p_date) limit 1;
  if found then
    has_shift := true; req_min := v.required_minutes; grace_min := v.grace_minutes;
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

  select exists (select 1 from public.company_holidays h where h.company_id = p_company and h.holiday_date = p_date) into is_holiday;
  select exists (select 1 from public.employee_leave_requests l where l.company_id = p_company and l.employee_id = p_user
                 and l.status = 'approved' and p_date between l.start_date and l.end_date) into is_leave;
  select exists (select 1 from public.attendance_requests r where r.company_id = p_company and r.user_id = p_user
                 and r.request_type = 'wfh' and r.status = 'approved' and p_date between r.start_date and r.end_date) into is_wfh;
  select exists (select 1 from public.attendance_requests r where r.company_id = p_company and r.user_id = p_user
                 and r.request_type = 'on_duty' and r.status = 'approved' and p_date between r.start_date and r.end_date) into is_onduty;

  select count(*), count(*) filter (where clock_out_at is null), min(clock_in_at), max(coalesce(clock_out_at, now_ts)),
         coalesce(sum(greatest(0, floor(extract(epoch from (coalesce(clock_out_at, now_ts) - clock_in_at)) / 60))::int), 0),
         coalesce(jsonb_agg(jsonb_build_object('id', id, 'clock_in_at', clock_in_at, 'clock_out_at', clock_out_at,
           'open', clock_out_at is null,
           'worked_minutes', greatest(0, floor(extract(epoch from (coalesce(clock_out_at, now_ts) - clock_in_at)) / 60))::int) order by clock_in_at), '[]'::jsonb)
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
      day_status := case when now_ts > end_at + interval '12 hours' then 'missed_clock_out' else 'working' end;
    else
      day_status := case when now_ts > ((p_date + 1)::timestamp at time zone tz) + interval '12 hours' then 'missed_clock_out' else 'working' end;
    end if;
  elsif sess_count > 0 then
    day_status := case when on_time is false then 'late' else 'present' end;
  elsif is_wfh then day_status := 'wfh';
  elsif is_leave then day_status := 'leave';
  elsif is_holiday then day_status := 'holiday';
  elsif is_weekly_off then day_status := 'weekly_off';
  elsif not has_shift then day_status := 'no_shift';
  elsif p_date > local_today then day_status := 'upcoming';
  elsif p_date = local_today and end_at is not null and now_ts < end_at then day_status := 'not_started';
  else day_status := 'absent';
  end if;

  return jsonb_build_object(
    'date', p_date, 'weekday', to_char(p_date, 'Dy'), 'hidden', false,
    'shift_id', case when has_shift then v.id else null end,
    'shift_name', case when has_shift then v.name else null end,
    'shift_start', case when has_shift then to_char(v.start_time, 'HH24:MI') else null end,
    'shift_end', case when has_shift then to_char(v.end_time, 'HH24:MI') else null end,
    'shift_break_minutes', case when has_shift then v.break_minutes else 0 end,
    'required_minutes', req_min, 'grace_minutes', grace_min,
    'has_target', has_shift and req_min > 0,
    'worked_minutes', eff_min, 'gross_minutes', gross_min, 'break_minutes', brk_min,
    'open_sessions', open_count, 'session_count', sess_count,
    'first_in', first_in, 'last_out', case when open_count > 0 then null else last_out end,
    'on_time', on_time, 'is_weekly_off', is_weekly_off, 'is_holiday', is_holiday,
    'is_leave', is_leave, 'is_wfh', is_wfh, 'is_on_duty', is_onduty,
    'status', day_status, 'sessions', sessions
  );
end;
$$;

create or replace function public.my_attendance_day(p_company uuid, p_date date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare tz text := private.dk_company_tz(p_company); local_today date := (now() at time zone tz)::date; d date;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  d := coalesce(p_date, local_today);
  return private.dk_day_json_v2(p_company, auth.uid(), d) || jsonb_build_object('server_now', now(), 'today', local_today, 'timezone', tz, 'joining_date', private.dk_employee_joining_date(p_company, auth.uid()));
end;
$$;
grant execute on function public.my_attendance_day(uuid, date) to authenticated;

create or replace function public.my_attendance_history(p_company uuid, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare start_d date; end_d date; jd date; out_arr jsonb;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  jd := private.dk_employee_joining_date(p_company, auth.uid());
  start_d := greatest(least(p_from, p_to), jd);
  end_d := greatest(p_from, p_to);
  if end_d < start_d then return jsonb_build_object('from', start_d, 'to', end_d, 'days', '[]'::jsonb); end if;
  if end_d > start_d + 400 then end_d := start_d + 400; end if;
  select coalesce(jsonb_agg(private.dk_day_json_v2(p_company, auth.uid(), d::date) order by d), '[]'::jsonb)
  into out_arr from generate_series(start_d, end_d, interval '1 day') d;
  return jsonb_build_object('from', start_d, 'to', end_d, 'joining_date', jd, 'days', out_arr);
end;
$$;
grant execute on function public.my_attendance_history(uuid, date, date) to authenticated;

create or replace function public.attendance_calendar(p_company uuid, p_month date default null)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare tz text := private.dk_company_tz(p_company);
  m date := date_trunc('month', coalesce(p_month, (now() at time zone tz)::date))::date;
  e date; jd date; s date;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  e := (m + interval '1 month - 1 day')::date;
  jd := private.dk_employee_joining_date(p_company, auth.uid());
  s := greatest(m, jd);
  return jsonb_build_object('month', to_char(m, 'YYYY-MM'), 'joining_date', jd, 'days', (
    select coalesce(jsonb_agg(private.dk_day_json_v2(p_company, auth.uid(), d::date) order by d), '[]'::jsonb)
    from generate_series(s, e, interval '1 day') d where s <= e
  ));
end;
$$;
grant execute on function public.attendance_calendar(uuid, date) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Team attendance + pending requests (managers only, scoped, no platform users)
-- ---------------------------------------------------------------------------
create or replace function public.team_attendance_list(p_company uuid, p_from date, p_to date)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  hr constant text[] := array['company_owner','owner','company_admin','admin','hr_admin','hr'];
  mgrs constant text[] := array['manager','team_leader','team_lead','director','managing_director','vice_president','senior_manager','deputy_manager'];
  me_team uuid; me_dept uuid; is_hr boolean; is_dh boolean; is_mgr boolean;
begin
  perform private.dk_require(p_company, 'attendance.team.view');
  is_hr := private.dk_has_role(p_company, hr);
  is_dh := private.dk_has_role(p_company, array['department_head']);
  is_mgr := private.dk_has_role(p_company, mgrs);
  select e.team_id, e.department_id into me_team, me_dept
  from public.company_employees e where e.company_id = p_company and e.user_id = auth.uid() limit 1;
  return (
    with scoped as (
      select m.user_id, coalesce(p.full_name, '') as full_name, coalesce(p.designation, '') as designation,
             coalesce(d.name, '') as department
      from public.company_memberships m
      join public.profiles p on p.id = m.user_id
      left join public.company_employees e on e.company_id = m.company_id and e.user_id = m.user_id
      left join public.company_departments d on d.id = e.department_id
      where m.company_id = p_company and m.status = 'active'
        and not private.dk_is_platform_user(m.user_id)
        and (is_hr
          or (is_dh and me_dept is not null and e.department_id = me_dept)
          or (is_mgr and me_team is not null and e.team_id = me_team)
          or (is_mgr and me_team is null and me_dept is not null and e.department_id = me_dept))
    ), agg as (
      select s.user_id, count(distinct s.work_date)::int as days_worked,
             coalesce(sum(greatest(0, floor(extract(epoch from (coalesce(s.clock_out_at, now()) - s.clock_in_at)) / 60))), 0)::numeric as mins
      from public.attendance_sessions s
      where s.company_id = p_company and s.work_date between p_from and p_to
      group by s.user_id
    )
    select coalesce(jsonb_agg(jsonb_build_object(
      'user_id', sc.user_id, 'full_name', sc.full_name, 'designation', sc.designation, 'department', sc.department,
      'days_worked', coalesce(a.days_worked, 0), 'total_minutes', coalesce(a.mins, 0),
      'avg_minutes', case when coalesce(a.days_worked,0) > 0 then round(a.mins / a.days_worked) else 0 end
    ) order by sc.full_name), '[]'::jsonb)
    from scoped sc left join agg a on a.user_id = sc.user_id
  );
end;
$$;
grant execute on function public.team_attendance_list(uuid, date, date) to authenticated;

create or replace function public.team_pending_attendance(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare out_req jsonb; out_corr jsonb;
begin
  perform private.dk_require(p_company, 'attendance.team.view');
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', r.id, 'kind', 'request', 'user_id', r.user_id, 'request_type', r.request_type,
    'start_date', r.start_date, 'end_date', r.end_date, 'from_time', r.from_time, 'to_time', r.to_time,
    'reason', r.reason, 'status', r.status, 'user_name', coalesce(p.full_name, ''))
    order by r.created_at desc), '[]'::jsonb)
  into out_req
  from public.attendance_requests r left join public.profiles p on p.id = r.user_id
  where r.company_id = p_company and r.status = 'pending' and r.user_id <> auth.uid()
    and not private.dk_is_platform_user(r.user_id) and private.dk_can_review_user(p_company, r.user_id);

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', c.id, 'kind', 'correction', 'user_id', c.user_id, 'work_date', c.work_date,
    'requested_in_at', c.requested_in_at, 'requested_out_at', c.requested_out_at,
    'reason', c.reason, 'status', c.status, 'user_name', coalesce(p.full_name, ''))
    order by c.created_at desc), '[]'::jsonb)
  into out_corr
  from public.attendance_corrections c left join public.profiles p on p.id = c.user_id
  where c.company_id = p_company and c.status = 'pending' and c.user_id <> auth.uid()
    and not private.dk_is_platform_user(c.user_id) and private.dk_can_review_user(p_company, c.user_id);
  return jsonb_build_object('requests', out_req, 'corrections', out_corr);
end;
$$;
grant execute on function public.team_pending_attendance(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. Realtime publication for HR settings -> employee auto-refresh
-- ---------------------------------------------------------------------------
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['company_shifts','company_shift_assignments','office_locations','employee_office_assignments','attendance_geo_settings','attendance_policies','attendance_sessions'] loop
      if to_regclass('public.' || t) is not null
         and not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;

commit;
