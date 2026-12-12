-- Daily Kharcha — migration 0004: organization structure and employees
--
-- Requires 0001 (roles) and 0003 (permissions, onboarding).
--
-- Adds per-company departments, designations, teams and employee records with a
-- reporting hierarchy. Existing memberships are backfilled; a trigger keeps new
-- memberships linked. All writes go through permission-checked RPCs.
--
-- REVIEW BEFORE APPLYING. Additive only.

begin;

-- ---------------------------------------------------------------------------
-- Departments / designations / teams
-- ---------------------------------------------------------------------------
create table if not exists public.company_departments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  code text,
  parent_department_id uuid references public.company_departments(id) on delete set null,
  manager_user_id uuid references auth.users(id) on delete set null,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists company_departments_name_uidx
  on public.company_departments (company_id, lower(name));
create unique index if not exists company_departments_code_uidx
  on public.company_departments (company_id, lower(code))
  where code is not null;
create index if not exists company_departments_company_idx
  on public.company_departments (company_id, active);

create table if not exists public.company_designations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  name text not null check (length(btrim(name)) between 1 and 120),
  level_rank integer not null default 100,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists company_designations_name_uidx
  on public.company_designations (company_id, lower(name));
create index if not exists company_designations_company_idx
  on public.company_designations (company_id, level_rank);

create table if not exists public.company_teams (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  department_id uuid references public.company_departments(id) on delete set null,
  name text not null check (length(btrim(name)) between 1 and 120),
  team_lead_user_id uuid references auth.users(id) on delete set null,
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists company_teams_name_uidx
  on public.company_teams (company_id, lower(name));
create index if not exists company_teams_company_idx
  on public.company_teams (company_id, department_id);

-- ---------------------------------------------------------------------------
-- Employee records
-- ---------------------------------------------------------------------------
create table if not exists public.company_employees (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  user_id uuid references auth.users(id) on delete set null,
  email text not null,
  full_name text,
  employee_code text,
  department_id uuid references public.company_departments(id) on delete set null,
  designation_id uuid references public.company_designations(id) on delete set null,
  team_id uuid references public.company_teams(id) on delete set null,
  reporting_to_user_id uuid references auth.users(id) on delete set null,
  team_lead_user_id uuid references auth.users(id) on delete set null,
  joining_date date,
  employment_status text not null default 'invited'
    check (employment_status in ('invited', 'pending_activation', 'active', 'inactive', 'suspended', 'resigned')),
  invited_at timestamptz not null default now(),
  activated_at timestamptz,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (reporting_to_user_id is null or user_id is null or reporting_to_user_id <> user_id),
  check (team_lead_user_id is null or user_id is null or team_lead_user_id <> user_id)
);

create unique index if not exists company_employees_company_user_uidx
  on public.company_employees (company_id, user_id)
  where user_id is not null;
create unique index if not exists company_employees_company_email_uidx
  on public.company_employees (company_id, lower(email));
create unique index if not exists company_employees_company_code_uidx
  on public.company_employees (company_id, lower(employee_code))
  where employee_code is not null;
create index if not exists company_employees_company_idx
  on public.company_employees (company_id, employment_status);
create index if not exists company_employees_manager_idx
  on public.company_employees (company_id, reporting_to_user_id);

-- Backfill existing active memberships.
insert into public.company_employees
  (company_id, user_id, email, employee_code, full_name, employment_status, joining_date)
select
  m.company_id,
  m.user_id,
  lower(coalesce(u.email, 'member-' || m.user_id::text)),
  'EMP-' || upper(left(replace(m.user_id::text, '-', ''), 8)),
  p.full_name,
  'active',
  m.created_at::date
from public.company_memberships m
left join auth.users u on u.id = m.user_id
left join public.profiles p on p.id = m.user_id
where m.status = 'active'
  and not exists (
    select 1 from public.company_employees e
    where e.company_id = m.company_id and e.user_id = m.user_id
  )
on conflict do nothing;

-- Keep new memberships linked to an employee record (invitations, onboarding).
create or replace function private.sync_company_employee()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_email text;
  v_name text;
  v_code text;
  v_status text;
begin
  select lower(coalesce(email, 'member-' || new.user_id::text)) into v_email
    from auth.users where id = new.user_id;
  select full_name into v_name from public.profiles where id = new.user_id;
  v_code := 'EMP-' || upper(left(replace(new.user_id::text, '-', ''), 8));
  v_status := case
    when new.status = 'active' then 'active'
    when new.status = 'invited' then 'invited'
    else 'inactive'
  end;

  insert into public.company_employees
    (company_id, user_id, email, employee_code, full_name, employment_status)
  values (new.company_id, new.user_id, coalesce(v_email, 'member-' || new.user_id::text),
          v_code, v_name, v_status)
  on conflict do nothing;

  update public.company_employees
     set employment_status = v_status,
         activated_at = case when new.status = 'active' then coalesce(activated_at, now()) else activated_at end,
         updated_at = now()
   where company_id = new.company_id and user_id = new.user_id;

  return new;
end;
$$;

drop trigger if exists sync_company_employee on public.company_memberships;
create trigger sync_company_employee
  after insert or update of status on public.company_memberships
  for each row execute function private.sync_company_employee();

-- Company audit trail for org changes.
create table if not exists public.company_audit_logs (
  id bigserial primary key,
  company_id uuid not null references public.companies(id) on delete cascade,
  actor_id uuid references auth.users(id),
  action text not null,
  entity_table text,
  entity_id uuid,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists company_audit_logs_company_idx
  on public.company_audit_logs (company_id, created_at desc);

create or replace function private.log_company_action(
  p_company uuid,
  p_action text,
  p_table text default null,
  p_entity uuid default null,
  p_detail jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.company_audit_logs (company_id, actor_id, action, entity_table, entity_id, detail)
  values (p_company, auth.uid(), p_action, p_table, p_entity, coalesce(p_detail, '{}'::jsonb));
$$;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.company_departments enable row level security;
alter table public.company_designations enable row level security;
alter table public.company_teams enable row level security;
alter table public.company_employees enable row level security;
alter table public.company_audit_logs enable row level security;

drop policy if exists company_departments_select on public.company_departments;
create policy company_departments_select on public.company_departments
  for select to authenticated using (private.is_company_member(company_id));

drop policy if exists company_designations_select on public.company_designations;
create policy company_designations_select on public.company_designations
  for select to authenticated using (private.is_company_member(company_id));

drop policy if exists company_teams_select on public.company_teams;
create policy company_teams_select on public.company_teams
  for select to authenticated using (private.is_company_member(company_id));

drop policy if exists company_employees_select on public.company_employees;
create policy company_employees_select on public.company_employees
  for select to authenticated
  using (
    private.is_company_member(company_id)
    and (
      user_id = auth.uid()
      or private.has_permission(company_id, 'employees')
      or private.has_permission(company_id, 'expense_approve')
      or private.has_permission(company_id, 'leave_approve')
    )
  );

drop policy if exists company_audit_logs_select on public.company_audit_logs;
create policy company_audit_logs_select on public.company_audit_logs
  for select to authenticated
  using (
    private.is_company_member(company_id)
    and private.has_permission(company_id, 'configure')
  );

-- Org writes are RPC-only.
revoke insert, update, delete on public.company_departments from authenticated, anon;
revoke insert, update, delete on public.company_designations from authenticated, anon;
revoke insert, update, delete on public.company_teams from authenticated, anon;
revoke insert, update, delete on public.company_employees from authenticated, anon;
revoke insert, update, delete on public.company_audit_logs from authenticated, anon;
grant select on public.company_departments, public.company_designations,
  public.company_teams, public.company_employees, public.company_audit_logs to authenticated;
grant all on public.company_departments, public.company_designations,
  public.company_teams, public.company_employees, public.company_audit_logs to service_role;

-- ---------------------------------------------------------------------------
-- RPCs: departments / designations / teams
-- ---------------------------------------------------------------------------
create or replace function public.company_save_department(
  p_company uuid,
  p_id uuid default null,
  p_name text default null,
  p_code text default null,
  p_parent uuid default null,
  p_manager uuid default null,
  p_active boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_parent uuid := p_parent;
begin
  if not (private.has_permission(p_company, 'employees') or private.has_permission(p_company, 'configure')) then
    raise exception 'Not allowed to manage departments';
  end if;
  if p_name is null or length(btrim(p_name)) < 2 then raise exception 'Department name is required'; end if;
  if p_parent is not null then
    if not exists (select 1 from public.company_departments d where d.id = p_parent and d.company_id = p_company) then
      raise exception 'Parent department is outside this company';
    end if;
    if p_id is not null and p_parent = p_id then raise exception 'A department cannot be its own parent'; end if;
    -- Cycle check: walk up from the proposed parent.
    declare v_walk uuid := p_parent; v_guard int := 0;
    begin
      while v_walk is not null and v_guard < 50 loop
        if p_id is not null and v_walk = p_id then raise exception 'Department hierarchy cycle detected'; end if;
        select d.parent_department_id into v_walk from public.company_departments d where d.id = v_walk;
        v_guard := v_guard + 1;
      end loop;
    end;
  end if;
  if p_manager is not null and not exists (
    select 1 from public.company_memberships m
    where m.company_id = p_company and m.user_id = p_manager and m.status = 'active'
  ) then
    raise exception 'Manager is not an active company member';
  end if;

  if p_id is null then
    insert into public.company_departments
      (company_id, name, code, parent_department_id, manager_user_id, active, created_by)
    values
      (p_company, btrim(p_name), nullif(btrim(p_code), ''), v_parent, p_manager, coalesce(p_active, true), auth.uid())
    returning id into v_id;
  else
    update public.company_departments
       set name = btrim(p_name),
           code = nullif(btrim(p_code), ''),
           parent_department_id = v_parent,
           manager_user_id = p_manager,
           active = coalesce(p_active, true),
           updated_at = now()
     where id = p_id and company_id = p_company
     returning id into v_id;
    if v_id is null then raise exception 'Department not found'; end if;
  end if;

  perform private.log_company_action(p_company, 'department.save', 'company_departments', v_id,
    jsonb_build_object('name', p_name, 'parent', v_parent));
  return v_id;
end;
$$;

create or replace function public.company_save_designation(
  p_company uuid,
  p_id uuid default null,
  p_name text default null,
  p_level_rank integer default 100,
  p_active boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare v_id uuid;
begin
  if not (private.has_permission(p_company, 'employees') or private.has_permission(p_company, 'configure')) then
    raise exception 'Not allowed to manage designations';
  end if;
  if p_name is null or length(btrim(p_name)) < 2 then raise exception 'Designation name is required'; end if;

  if p_id is null then
    insert into public.company_designations (company_id, name, level_rank, active, created_by)
    values (p_company, btrim(p_name), coalesce(p_level_rank, 100), coalesce(p_active, true), auth.uid())
    returning id into v_id;
  else
    update public.company_designations
       set name = btrim(p_name), level_rank = coalesce(p_level_rank, 100),
           active = coalesce(p_active, true), updated_at = now()
     where id = p_id and company_id = p_company
     returning id into v_id;
    if v_id is null then raise exception 'Designation not found'; end if;
  end if;

  perform private.log_company_action(p_company, 'designation.save', 'company_designations', v_id,
    jsonb_build_object('name', p_name));
  return v_id;
end;
$$;

create or replace function public.company_save_team(
  p_company uuid,
  p_id uuid default null,
  p_name text default null,
  p_department uuid default null,
  p_team_lead uuid default null,
  p_active boolean default true
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare v_id uuid;
begin
  if not (private.has_permission(p_company, 'employees') or private.has_permission(p_company, 'configure')) then
    raise exception 'Not allowed to manage teams';
  end if;
  if p_name is null or length(btrim(p_name)) < 2 then raise exception 'Team name is required'; end if;
  if p_department is not null and not exists (
    select 1 from public.company_departments d where d.id = p_department and d.company_id = p_company
  ) then raise exception 'Department is outside this company'; end if;
  if p_team_lead is not null and not exists (
    select 1 from public.company_memberships m
    where m.company_id = p_company and m.user_id = p_team_lead and m.status = 'active'
  ) then raise exception 'Team lead is not an active company member'; end if;

  if p_id is null then
    insert into public.company_teams (company_id, department_id, name, team_lead_user_id, active, created_by)
    values (p_company, p_department, btrim(p_name), p_team_lead, coalesce(p_active, true), auth.uid())
    returning id into v_id;
  else
    update public.company_teams
       set name = btrim(p_name), department_id = p_department,
           team_lead_user_id = p_team_lead, active = coalesce(p_active, true), updated_at = now()
     where id = p_id and company_id = p_company
     returning id into v_id;
    if v_id is null then raise exception 'Team not found'; end if;
  end if;

  perform private.log_company_action(p_company, 'team.save', 'company_teams', v_id,
    jsonb_build_object('name', p_name));
  return v_id;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPCs: employees
-- ---------------------------------------------------------------------------
create or replace function public.company_save_employee(
  p_company uuid,
  p_id uuid default null,
  p_email text default null,
  p_full_name text default null,
  p_employee_code text default null,
  p_department uuid default null,
  p_designation uuid default null,
  p_team uuid default null,
  p_reporting_to uuid default null,
  p_team_lead uuid default null,
  p_joining_date date default null,
  p_status text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_user uuid;
  v_code text;
begin
  if not private.has_permission(p_company, 'employees') and not private.has_permission(p_company, 'configure') then
    raise exception 'Not allowed to manage employees';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Valid employee email required'; end if;
  if p_department is not null and not exists (select 1 from public.company_departments d where d.id=p_department and d.company_id=p_company) then
    raise exception 'Department is outside this company';
  end if;
  if p_designation is not null and not exists (select 1 from public.company_designations d where d.id=p_designation and d.company_id=p_company) then
    raise exception 'Designation is outside this company';
  end if;
  if p_team is not null and not exists (select 1 from public.company_teams t where t.id=p_team and t.company_id=p_company) then
    raise exception 'Team is outside this company';
  end if;
  if p_reporting_to is not null and not exists (
    select 1 from public.company_memberships m where m.company_id=p_company and m.user_id=p_reporting_to and m.status='active'
  ) then raise exception 'Reporting manager is not an active member'; end if;
  if p_team_lead is not null and not exists (
    select 1 from public.company_memberships m where m.company_id=p_company and m.user_id=p_team_lead and m.status='active'
  ) then raise exception 'Team lead is not an active member'; end if;

  select id into v_user from auth.users where lower(email) = v_email limit 1;
  if p_reporting_to is not null and v_user is not null and p_reporting_to = v_user then
    raise exception 'An employee cannot report to themselves';
  end if;
  if p_team_lead is not null and v_user is not null and p_team_lead = v_user then
    raise exception 'An employee cannot be their own team lead';
  end if;
  if p_status is not null and p_status not in ('invited','pending_activation','active','inactive','suspended','resigned') then
    raise exception 'Invalid employment status';
  end if;

  v_id := p_id;
  -- Upsert by email or linked user: memberships already create an employee row.
  if v_id is null then
    select e.id into v_id
      from public.company_employees e
     where e.company_id = p_company
       and (lower(e.email) = v_email or (v_user is not null and e.user_id = v_user))
     limit 1;
  end if;

  if v_id is null then
    insert into public.company_employees
      (company_id, user_id, email, full_name, employee_code, department_id, designation_id,
       team_id, reporting_to_user_id, team_lead_user_id, joining_date, employment_status, created_by)
    values
      (p_company, v_user, v_email, nullif(btrim(p_full_name), ''),
       nullif(upper(btrim(coalesce(p_employee_code, ''))), ''),
       p_department, p_designation, p_team, p_reporting_to, p_team_lead,
       p_joining_date, coalesce(p_status, case when v_user is null then 'invited' else 'active' end), auth.uid())
    returning id into v_id;
  else
    update public.company_employees
       set email = v_email,
           full_name = coalesce(nullif(btrim(p_full_name), ''), full_name),
           employee_code = coalesce(nullif(upper(btrim(coalesce(p_employee_code, ''))), ''), employee_code),
           department_id = p_department,
           designation_id = p_designation,
           team_id = p_team,
           reporting_to_user_id = p_reporting_to,
           team_lead_user_id = p_team_lead,
           joining_date = coalesce(p_joining_date, joining_date),
           employment_status = coalesce(p_status, employment_status),
           user_id = coalesce(v_user, user_id),
           activated_at = case when coalesce(p_status, employment_status) = 'active' then coalesce(activated_at, now()) else activated_at end,
           updated_at = now()
     where id = v_id and company_id = p_company
     returning id into v_id;
    if v_id is null then raise exception 'Employee not found'; end if;
  end if;

  -- Ensure an employee code exists.
  select employee_code into v_code from public.company_employees where id = v_id;
  if v_code is null then
    update public.company_employees
       set employee_code = 'EMP-' || upper(left(replace(v_id::text, '-', ''), 6))
     where id = v_id;
  end if;

  perform private.log_company_action(p_company, 'employee.save', 'company_employees', v_id,
    jsonb_build_object('email', v_email, 'status', p_status));
  return v_id;
end;
$$;

create or replace function public.company_employee_import(p_company uuid, p_rows jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row jsonb;
  v_i int := 0;
  v_ok int := 0;
  v_fail int := 0;
  v_errors jsonb := '[]'::jsonb;
  v_dept uuid;
  v_desig uuid;
  v_report uuid;
  v_dept_name text;
  v_desig_name text;
  v_report_email text;
begin
  if not private.has_permission(p_company, 'employees') and not private.has_permission(p_company, 'configure') then
    raise exception 'Not allowed to import employees';
  end if;
  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then raise exception 'Rows must be a JSON array'; end if;

  for v_row in select value from jsonb_array_elements(p_rows) loop
    v_i := v_i + 1;
    begin
      v_dept := null; v_desig := null; v_report := null;

      v_dept_name := nullif(btrim(coalesce(v_row ->> 'department', '')), '');
      if v_dept_name is not null then
        select id into v_dept from public.company_departments
         where company_id = p_company and lower(name) = lower(v_dept_name) limit 1;
        if v_dept is null then
          insert into public.company_departments (company_id, name, created_by)
          values (p_company, v_dept_name, auth.uid()) returning id into v_dept;
        end if;
      end if;

      v_desig_name := nullif(btrim(coalesce(v_row ->> 'designation', '')), '');
      if v_desig_name is not null then
        select id into v_desig from public.company_designations
         where company_id = p_company and lower(name) = lower(v_desig_name) limit 1;
        if v_desig is null then
          insert into public.company_designations (company_id, name, created_by)
          values (p_company, v_desig_name, auth.uid()) returning id into v_desig;
        end if;
      end if;

      v_report_email := nullif(lower(btrim(coalesce(v_row ->> 'reporting_email', ''))), '');
      if v_report_email is not null then
        select user_id into v_report from public.company_employees
         where company_id = p_company and lower(email) = v_report_email limit 1;
      end if;

      perform public.company_save_employee(
        p_company,
        null,
        v_row ->> 'email',
        v_row ->> 'full_name',
        v_row ->> 'employee_code',
        v_dept,
        v_desig,
        null,
        v_report,
        null,
        nullif(v_row ->> 'joining_date', '')::date,
        coalesce(nullif(v_row ->> 'status', ''), 'invited')
      );
      v_ok := v_ok + 1;
    exception when others then
      v_fail := v_fail + 1;
      v_errors := v_errors || jsonb_build_array(jsonb_build_object('row', v_i, 'error', sqlerrm));
    end;
  end loop;

  perform private.log_company_action(p_company, 'employee.import', 'company_employees', null,
    jsonb_build_object('rows', v_i, 'ok', v_ok, 'failed', v_fail));
  return jsonb_build_object('rows', v_i, 'imported', v_ok, 'failed', v_fail, 'errors', v_errors);
end;
$$;

create or replace function public.company_org_directory(p_company uuid)
returns table (
  employee_id uuid,
  user_id uuid,
  full_name text,
  email text,
  employee_code text,
  department text,
  designation text,
  team text,
  reporting_to_user_id uuid,
  reporting_to_name text,
  team_lead_name text,
  employment_status text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not private.is_company_member(p_company) then raise exception 'Company access denied'; end if;
  return query
  select
    e.id, e.user_id,
    coalesce(e.full_name, p.full_name, e.email),
    e.email,
    e.employee_code,
    d.name, g.name, t.name,
    e.reporting_to_user_id,
    coalesce(mp.full_name, mu.email),
    coalesce(tp.full_name, tu.email),
    e.employment_status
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
  order by coalesce(d.name, ''), coalesce(e.full_name, e.email);
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on function public.company_save_department(uuid, uuid, text, text, uuid, uuid, boolean) from public, anon;
revoke execute on function public.company_save_designation(uuid, uuid, text, integer, boolean) from public, anon;
revoke execute on function public.company_save_team(uuid, uuid, text, uuid, uuid, boolean) from public, anon;
revoke execute on function public.company_save_employee(uuid, uuid, text, text, text, uuid, uuid, uuid, uuid, uuid, date, text) from public, anon;
revoke execute on function public.company_employee_import(uuid, jsonb) from public, anon;
revoke execute on function public.company_org_directory(uuid) from public, anon;

grant execute on function public.company_save_department(uuid, uuid, text, text, uuid, uuid, boolean) to authenticated, service_role;
grant execute on function public.company_save_designation(uuid, uuid, text, integer, boolean) to authenticated, service_role;
grant execute on function public.company_save_team(uuid, uuid, text, uuid, uuid, boolean) to authenticated, service_role;
grant execute on function public.company_save_employee(uuid, uuid, text, text, text, uuid, uuid, uuid, uuid, uuid, date, text) to authenticated, service_role;
grant execute on function public.company_employee_import(uuid, jsonb) to authenticated, service_role;
grant execute on function public.company_org_directory(uuid) to authenticated, service_role;

commit;

-- Verification (read-only):
-- select company_id, count(*) from public.company_employees group by company_id;
-- select * from public.company_org_directory('<company-uuid>');
-- select company_id, action, entity_table, created_at from public.company_audit_logs order by created_at desc limit 20;
