-- Daily Kharcha — migration 0005: role engine v2 (platform + organization)
--
-- Requires 0001 (company roles), 0003 (platform tenancy / permission catalogue)
-- and 0004 (org structure / employees).
--
-- Adds:
--   * platform role taxonomy: owner, super_admin, platform_admin, customer_support,
--     security_auditor, developer, finance_admin (legacy "support" kept)
--   * organization role taxonomy: Company Admin, HR Admin, Finance Admin,
--     Department Head, Manager, Team Leader, Employee, Viewer + existing hierarchy
--   * scoped company permissions (own / team / department / organization)
--   * multi-organization session RPCs (my_organizations, switch_organization,
--     my_role_context) that validate membership server-side
--   * permission-checked role management RPCs (save / delete / assign)
--   * platform role assignment RPC + user directory
--
-- REVIEW BEFORE APPLYING. Additive except for tightened RLS/grants on the two
-- role tables (direct writes are revoked; RPCs are the only write path).
-- Every existing membership, expense, leave and approval row is preserved.

begin;

-- ---------------------------------------------------------------------------
-- 1. Platform role taxonomy
-- ---------------------------------------------------------------------------
alter table public.profiles drop constraint if exists profiles_platform_role_chk;
alter table public.profiles
  add constraint profiles_platform_role_chk
  check (platform_role is null or platform_role in (
    'owner', 'super_admin', 'platform_admin', 'customer_support',
    'security_auditor', 'developer', 'finance_admin', 'support'
  ));

alter table public.platform_role_permissions
  drop constraint if exists platform_role_permissions_role_key_check;
alter table public.platform_role_permissions
  add constraint platform_role_permissions_role_key_check
  check (role_key in (
    'owner', 'super_admin', 'platform_admin', 'customer_support',
    'security_auditor', 'developer', 'finance_admin', 'support'
  ));

-- Deliberate correction of 0003: "support" only ever needed company.view.
delete from public.platform_role_permissions
 where role_key = 'support' and permission_key <> 'company.view';

insert into public.platform_role_permissions (role_key, permission_key)
select v.role_key, p.permission_key
from (values
  ('owner'), ('super_admin'), ('platform_admin'), ('customer_support'),
  ('security_auditor'), ('developer'), ('finance_admin'), ('support')
) as v(role_key)
cross join public.permissions p
where p.scope = 'platform'
  and case v.role_key
    when 'owner' then true
    when 'super_admin' then p.permission_key <> 'platform.settings.manage'
    when 'platform_admin' then p.permission_key in (
      'company.create', 'company.update', 'company.view', 'company.suspend',
      'company.activate', 'company.module.manage', 'subscription.manage',
      'platform.audit.view')
    when 'customer_support' then p.permission_key in ('company.view')
    when 'security_auditor' then p.permission_key in ('company.view', 'platform.audit.view')
    when 'developer' then p.permission_key in ('company.view', 'platform.settings.manage')
    when 'finance_admin' then p.permission_key in ('company.view', 'subscription.manage')
    when 'support' then p.permission_key in ('company.view')
    else false
  end
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- 2. Permission catalogue: scope levels + organization permissions
-- ---------------------------------------------------------------------------
alter table public.permissions add column if not exists scope_level text;
update public.permissions
   set scope_level = case when scope = 'platform' then 'platform' else 'organization' end
 where scope_level is null;
alter table public.permissions alter column scope_level set default 'organization';
alter table public.permissions alter column scope_level set not null;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'permissions_scope_level_chk') then
    alter table public.permissions
      add constraint permissions_scope_level_chk
      check (scope_level in ('own', 'team', 'department', 'organization', 'platform'));
  end if;
end $$;

insert into public.permissions (permission_key, scope, scope_level, label) values
  ('organization.view',   'company', 'organization', 'View organization details'),
  ('organization.update', 'company', 'organization', 'Update organization details'),
  ('employee.view',       'company', 'organization', 'View employees'),
  ('employee.delete',     'company', 'organization', 'Remove employees'),
  ('expense.create',      'company', 'own',          'Create expenses'),
  ('expense.reject',      'company', 'organization', 'Reject expenses'),
  ('report.view',         'company', 'organization', 'View reports'),
  ('report.export',       'company', 'organization', 'Export reports'),
  ('role.manage',         'company', 'organization', 'Manage roles and permissions'),
  ('invitation.create',   'company', 'organization', 'Invite employees')
on conflict (permission_key) do nothing;

-- ---------------------------------------------------------------------------
-- 3. Scope-aware permission engine
-- ---------------------------------------------------------------------------
create or replace function private.permission_scope_rank(p_scope text)
returns integer
language sql
immutable
as $$
  select case p_scope
    when 'own' then 1
    when 'team' then 2
    when 'department' then 3
    when 'organization' then 4
    when 'platform' then 5
    else 0
  end;
$$;

alter table public.company_role_permissions
  add column if not exists scope_level text not null default 'organization';

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'company_role_permissions_scope_chk') then
    alter table public.company_role_permissions
      add constraint company_role_permissions_scope_chk
      check (scope_level in ('own', 'team', 'department', 'organization'));
  end if;
end $$;

-- Replace 0001 helper: JSONB flag OR normalized grant. Same signature, so RLS
-- policies created in 0001/0003 keep working.
create or replace function private.has_permission(p_company uuid, p_key text, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select case
      when m.role_id is not null then
        coalesce((r.permissions ->> p_key)::boolean, false)
        or exists (
          select 1 from public.company_role_permissions crp
          where crp.role_id = m.role_id and crp.permission_key = p_key
        )
      when m.role in ('company_owner', 'owner') then true
      when m.role = 'company_admin' then p_key in (
        'admin_panel', 'employees', 'expense_approve', 'leave_approve',
        'finance', 'itc_review', 'exports', 'configure', 'notifications',
        'organization.view', 'organization.update', 'employee.view',
        'employee.delete', 'expense.create', 'expense.reject', 'report.view',
        'report.export', 'role.manage', 'invitation.create')
      when m.role = 'hr_admin' then p_key in (
        'admin_panel', 'employees', 'expense_approve', 'leave_approve',
        'notifications', 'organization.view', 'employee.view',
        'invitation.create', 'report.view', 'report.export')
      when m.role = 'manager' then p_key in (
        'expense_approve', 'leave_approve', 'employee.view', 'expense.view',
        'expense.reject', 'report.view')
      else false
    end
    from public.company_memberships m
    left join public.company_roles r
      on r.id = m.role_id and r.active
    where m.company_id = p_company
      and m.user_id = p_user
      and m.status = 'active'
    limit 1
  ), false);
$$;

create or replace function private.has_permission_scope(
  p_company uuid,
  p_key text,
  p_min_scope text default 'own',
  p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select case
      when m.role_id is not null then exists (
        select 1
        from public.company_role_permissions crp
        where crp.role_id = m.role_id
          and crp.permission_key = p_key
          and private.permission_scope_rank(crp.scope_level)
              >= private.permission_scope_rank(p_min_scope)
      )
      else private.has_permission(p_company, p_key, p_user)
    end
    from public.company_memberships m
    where m.company_id = p_company
      and m.user_id = p_user
      and m.status = 'active'
    limit 1
  ), false);
$$;

-- Department / team / own record visibility for employee data.
create or replace function private.can_access_employee(
  p_company uuid,
  p_target_user uuid,
  p_scope text,
  p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_scope
    when 'own' then p_target_user = p_user
    when 'organization' then exists (
      select 1 from public.company_memberships m
      where m.company_id = p_company and m.user_id = p_user and m.status = 'active')
    when 'department' then exists (
      select 1
      from public.company_employees me
      join public.company_employees t
        on t.company_id = me.company_id and t.department_id = me.department_id
      where me.company_id = p_company
        and me.user_id = p_user
        and me.department_id is not null
        and t.user_id = p_target_user)
    when 'team' then exists (
      select 1
      from public.company_employees t
      where t.company_id = p_company
        and t.user_id = p_target_user
        and (t.team_lead_user_id = p_user
             or t.team_id in (
               select me.team_id from public.company_employees me
               where me.company_id = p_company
                 and me.user_id = p_user
                 and me.team_id is not null)))
    else false
  end;
$$;

-- ---------------------------------------------------------------------------
-- 4. Organization role catalogue v2
-- ---------------------------------------------------------------------------
-- Labels for the roles that already exist (keys stay stable for compatibility).
update public.company_roles set label = 'Company Admin' where role_key = 'admin' and is_system;
update public.company_roles set label = 'HR Admin'      where role_key = 'hr'    and is_system;
update public.company_roles set label = 'Employee'      where role_key = 'associate' and is_system;

-- Extend the seeder with the missing organization roles. Ranks 25/35/65/95 are
-- free in the 0001 hierarchy (0..90 in steps of 10).
create or replace function private.seed_company_roles(p_company uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.company_roles
    (company_id, role_key, label, rank, approval_authority, is_system, permissions)
  select
    p_company, v.role_key, v.label, v.rank, v.approval_authority, v.is_system, v.permissions::jsonb
  from (values
    ('owner', 'Company Owner', 0, true, true,
     '{"admin_panel":true,"employees":true,"expense_approve":true,"leave_approve":true,"finance":true,"itc_review":true,"exports":true,"configure":true,"notifications":true,"organization.view":true,"organization.update":true,"employee.view":true,"employee.delete":true,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":true,"role.manage":true,"invitation.create":true,"max_approval_amount":null}'),
    ('admin', 'Company Admin', 10, true, true,
     '{"admin_panel":true,"employees":true,"expense_approve":true,"leave_approve":true,"finance":true,"itc_review":true,"exports":true,"configure":true,"notifications":true,"organization.view":true,"organization.update":true,"employee.view":true,"employee.delete":true,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":true,"role.manage":true,"invitation.create":true,"max_approval_amount":null}'),
    ('hr', 'HR Admin', 20, true, true,
     '{"admin_panel":true,"employees":true,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":true,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":false,"report.view":true,"report.export":true,"role.manage":false,"invitation.create":true,"max_approval_amount":null}'),
    ('finance_admin', 'Finance Admin', 25, true, true,
     '{"admin_panel":true,"employees":false,"expense_approve":true,"leave_approve":false,"finance":true,"itc_review":true,"exports":true,"configure":false,"notifications":true,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":true,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('director', 'Director', 30, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('department_head', 'Department Head', 35, true, false,
     '{"admin_panel":false,"employees":true,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('managing_director', 'Managing Director', 40, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('vice_president', 'Vice President', 50, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('senior_manager', 'Senior Manager', 60, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('team_leader', 'Team Leader', 65, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('manager', 'Manager', 70, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('deputy_manager', 'Dy Manager', 80, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":true,"expense.reject":true,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('associate', 'Employee', 90, false, false,
     '{"admin_panel":false,"employees":false,"expense_approve":false,"leave_approve":false,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":false,"employee.delete":false,"expense.create":true,"expense.reject":false,"report.view":true,"report.export":false,"role.manage":false,"invitation.create":false,"max_approval_amount":null}'),
    ('viewer', 'Viewer', 95, false, false,
     '{"admin_panel":false,"employees":false,"expense_approve":false,"leave_approve":false,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"organization.view":true,"organization.update":false,"employee.view":true,"employee.delete":false,"expense.create":false,"expense.reject":false,"report.view":true,"report.export":true,"role.manage":false,"invitation.create":false,"max_approval_amount":null}')
  ) as v(role_key, label, rank, approval_authority, is_system, permissions)
  on conflict (company_id, role_key) do nothing;
$$;

-- Seed the new roles for companies that already exist.
select private.seed_company_roles(c.id)
from public.companies c
where exists (select 1 from public.company_roles r where r.company_id = c.id)
  and not exists (
    select 1 from public.company_roles r
    where r.company_id = c.id and r.role_key in (
      'finance_admin', 'department_head', 'team_leader', 'viewer'));

-- Legacy text role -> catalogue mapping, now including the new keys.
create or replace function private.sync_membership_role_id()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.role_id is null then
    select r.id into new.role_id
    from public.company_roles r
    where r.company_id = new.company_id
      and r.role_key = case lower(new.role)
        when 'owner' then 'owner'
        when 'company_owner' then 'owner'
        when 'admin' then 'admin'
        when 'company_admin' then 'admin'
        when 'hr' then 'hr'
        when 'hr_admin' then 'hr'
        when 'finance_admin' then 'finance_admin'
        when 'finance' then 'finance_admin'
        when 'accounts' then 'finance_admin'
        when 'department_head' then 'department_head'
        when 'director' then 'director'
        when 'managing_director' then 'managing_director'
        when 'vice_president' then 'vice_president'
        when 'senior_manager' then 'senior_manager'
        when 'team_leader' then 'team_leader'
        when 'team_lead' then 'team_leader'
        when 'manager' then 'manager'
        when 'deputy_manager' then 'deputy_manager'
        when 'employee' then 'associate'
        when 'associate' then 'associate'
        when 'viewer' then 'viewer'
        else null
      end
    limit 1;
  end if;
  return new;
end;
$$;

update public.company_memberships m
   set role_id = r.id
  from public.company_roles r
 where m.company_id = r.company_id
   and m.role_id is null
   and r.role_key = case lower(m.role)
     when 'finance_admin' then 'finance_admin'
     when 'finance' then 'finance_admin'
     when 'accounts' then 'finance_admin'
     when 'department_head' then 'department_head'
     when 'team_leader' then 'team_leader'
     when 'team_lead' then 'team_leader'
     when 'viewer' then 'viewer'
     else null
   end;

-- ---------------------------------------------------------------------------
-- 5. Normalized, scoped grants
-- ---------------------------------------------------------------------------
-- Existing grants keep organization scope by default; tighten by role.
update public.company_role_permissions crp
   set scope_level = case r.role_key
     when 'associate' then 'own'
     when 'manager' then 'team'
     when 'deputy_manager' then 'team'
     when 'team_leader' then 'team'
     when 'department_head' then 'department'
     else 'organization'
   end
  from public.company_roles r
 where r.id = crp.role_id;

insert into public.company_role_permissions (role_id, permission_key, scope_level)
select r.id, v.permission_key, v.scope_level
from public.company_roles r
join (values
  -- new organization permissions for existing roles
  ('owner','organization.view','organization'), ('owner','organization.update','organization'),
  ('owner','employee.view','organization'), ('owner','employee.delete','organization'),
  ('owner','expense.create','organization'), ('owner','expense.reject','organization'),
  ('owner','report.view','organization'), ('owner','report.export','organization'),
  ('owner','role.manage','organization'), ('owner','invitation.create','organization'),
  ('admin','organization.view','organization'), ('admin','organization.update','organization'),
  ('admin','employee.view','organization'), ('admin','employee.delete','organization'),
  ('admin','expense.create','organization'), ('admin','expense.reject','organization'),
  ('admin','report.view','organization'), ('admin','report.export','organization'),
  ('admin','role.manage','organization'), ('admin','invitation.create','organization'),
  -- legacy JSONB keys use underscores; bridge them to the dotted catalogue
  ('owner','expense.approve','organization'), ('owner','leave.approve','organization'),
  ('owner','salary.view','organization'), ('owner','salary.manage','organization'),
  ('owner','itc.review','organization'), ('owner','reports.export','organization'),
  ('owner','settings.manage','organization'), ('owner','notification.manage','organization'),
  ('admin','expense.approve','organization'), ('admin','leave.approve','organization'),
  ('admin','salary.view','organization'), ('admin','salary.manage','organization'),
  ('admin','itc.review','organization'), ('admin','reports.export','organization'),
  ('admin','settings.manage','organization'), ('admin','notification.manage','organization'),
  ('hr','expense.approve','organization'), ('hr','leave.approve','organization'),
  ('hr','notification.manage','organization'),
  ('director','expense.approve','organization'), ('director','leave.approve','organization'),
  ('managing_director','expense.approve','organization'), ('managing_director','leave.approve','organization'),
  ('vice_president','expense.approve','organization'), ('vice_president','leave.approve','organization'),
  ('senior_manager','expense.approve','organization'), ('senior_manager','leave.approve','organization'),
  ('deputy_manager','expense.approve','team'), ('deputy_manager','leave.approve','team'),
  ('manager','expense.approve','team'), ('manager','leave.approve','team'),
  ('hr','organization.view','organization'), ('hr','employee.view','organization'),
  ('hr','report.view','organization'), ('hr','report.export','organization'),
  ('hr','invitation.create','organization'), ('hr','expense.create','own'),
  ('director','organization.view','organization'), ('director','report.view','organization'),
  ('managing_director','organization.view','organization'), ('managing_director','report.view','organization'),
  ('vice_president','organization.view','organization'), ('vice_president','report.view','organization'),
  ('senior_manager','organization.view','organization'), ('senior_manager','report.view','organization'),
  ('deputy_manager','organization.view','organization'), ('deputy_manager','report.view','organization'),
  ('manager','organization.view','team'), ('manager','employee.view','team'),
  ('manager','expense.create','own'), ('manager','expense.reject','team'),
  ('manager','report.view','team'),
  ('associate','organization.view','own'), ('associate','expense.create','own'),
  ('associate','report.view','own'),
  -- new roles: full catalogue rows
  ('finance_admin','organization.view','organization'), ('finance_admin','employee.view','organization'),
  ('finance_admin','expense.create','own'), ('finance_admin','expense.view','organization'),
  ('finance_admin','expense.approve','organization'), ('finance_admin','expense.reject','organization'),
  ('finance_admin','salary.view','organization'), ('finance_admin','salary.manage','organization'),
  ('finance_admin','reports.export','organization'), ('finance_admin','report.view','organization'),
  ('finance_admin','report.export','organization'), ('finance_admin','itc.review','organization'),
  ('finance_admin','notification.manage','organization'), ('finance_admin','leave.approve','organization'),
  ('department_head','organization.view','department'), ('department_head','employee.view','department'),
  ('department_head','expense.create','own'), ('department_head','expense.view','department'),
  ('department_head','expense.approve','department'), ('department_head','expense.reject','department'),
  ('department_head','leave.approve','department'), ('department_head','report.view','department'),
  ('team_leader','organization.view','team'), ('team_leader','employee.view','team'),
  ('team_leader','expense.create','own'), ('team_leader','expense.view','team'),
  ('team_leader','expense.approve','team'), ('team_leader','expense.reject','team'),
  ('team_leader','leave.approve','team'), ('team_leader','report.view','team'),
  ('viewer','organization.view','organization'), ('viewer','employee.view','organization'),
  ('viewer','expense.view','organization'), ('viewer','report.view','organization'),
  ('viewer','salary.view','organization')
) as v(role_key, permission_key, scope_level)
  on v.role_key = r.role_key
on conflict (role_id, permission_key)
do update set scope_level = excluded.scope_level;

-- New companies are seeded after this migration runs, so normalized grants
-- must be produced whenever a role row is inserted. The trigger mirrors the
-- JSONB map; RPC writes (array form) keep their explicit scope rows.
create or replace function private.mirror_role_permissions()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_scope text;
begin
  if jsonb_typeof(new.permissions) <> 'object' then
    return new;
  end if;
  v_scope := case new.role_key
    when 'associate' then 'own'
    when 'manager' then 'team'
    when 'deputy_manager' then 'team'
    when 'team_leader' then 'team'
    when 'department_head' then 'department'
    else 'organization'
  end;
  delete from public.company_role_permissions where role_id = new.id;
  insert into public.company_role_permissions (role_id, permission_key, scope_level)
  select new.id, p.permission_key, v_scope
  from public.permissions p
  where p.scope = 'company'
    and coalesce((new.permissions ->> p.permission_key)::boolean, false)
  on conflict (role_id, permission_key) do update set scope_level = excluded.scope_level;

  -- Bridge the 0001 JSONB key names (underscores) to the dotted catalogue.
  insert into public.company_role_permissions (role_id, permission_key, scope_level)
  select new.id, v.permission_key, v_scope
  from (values
    ('expense.approve',   coalesce((new.permissions ->> 'expense_approve')::boolean, false)),
    ('leave.approve',     coalesce((new.permissions ->> 'leave_approve')::boolean, false)),
    ('salary.view',       coalesce((new.permissions ->> 'finance')::boolean, false)),
    ('salary.manage',     coalesce((new.permissions ->> 'finance')::boolean, false)),
    ('itc.review',        coalesce((new.permissions ->> 'itc_review')::boolean, false)),
    ('reports.export',    coalesce((new.permissions ->> 'exports')::boolean, false)),
    ('notification.manage', coalesce((new.permissions ->> 'notifications')::boolean, false)),
    ('settings.manage',   coalesce((new.permissions ->> 'configure')::boolean, false))
  ) as v(permission_key, granted)
  where v.granted
  on conflict (role_id, permission_key) do update set scope_level = excluded.scope_level;
  return new;
end;
$$;

drop trigger if exists mirror_role_permissions on public.company_roles;
create trigger mirror_role_permissions
  after insert or update of permissions on public.company_roles
  for each row execute function private.mirror_role_permissions();

-- Catch-up for roles that already existed when this migration ran.
insert into public.company_role_permissions (role_id, permission_key, scope_level)
select r.id, p.permission_key,
       case r.role_key
         when 'associate' then 'own'
         when 'manager' then 'team'
         when 'deputy_manager' then 'team'
         when 'team_leader' then 'team'
         when 'department_head' then 'department'
         else 'organization'
       end
from public.company_roles r
cross join public.permissions p
where p.scope = 'company'
  and coalesce((r.permissions ->> p.permission_key)::boolean, false)
on conflict (role_id, permission_key) do update set scope_level = excluded.scope_level;

-- ---------------------------------------------------------------------------
-- 6. RLS / grants: role tables become RPC-write-only
-- ---------------------------------------------------------------------------
drop policy if exists company_roles_insert on public.company_roles;
drop policy if exists company_roles_update on public.company_roles;
drop policy if exists company_roles_delete on public.company_roles;
drop policy if exists company_role_permissions_write on public.company_role_permissions;

revoke insert, update, delete on public.company_roles from authenticated, anon;
revoke insert, update, delete on public.company_role_permissions from authenticated, anon;
grant select on public.company_roles, public.company_role_permissions to authenticated;
grant all on public.company_roles, public.company_role_permissions to service_role;

-- ---------------------------------------------------------------------------
-- 7. Session context RPCs
-- ---------------------------------------------------------------------------
create or replace function public.my_organizations()
returns table (
  company_id uuid,
  company_name text,
  company_status text,
  role_key text,
  role_label text,
  role_rank integer,
  membership_status text
)
language sql
stable
security definer
set search_path = ''
as $$
  select m.company_id,
         c.company_name,
         c.status,
         coalesce(r.role_key, case lower(m.role)
           when 'company_owner' then 'owner'
           when 'owner' then 'owner'
           when 'company_admin' then 'admin'
           when 'admin' then 'admin'
           when 'hr_admin' then 'hr'
           when 'hr' then 'hr'
           else lower(m.role) end),
         coalesce(r.label, m.role),
         r.rank,
         m.status
  from public.company_memberships m
  join public.companies c on c.id = m.company_id
  left join public.company_roles r on r.id = m.role_id and r.active
  where m.user_id = auth.uid()
    and m.status = 'active'
  order by c.company_name;
$$;

create or replace function public.my_role_context(p_company uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_membership public.company_memberships%rowtype;
  v_role public.company_roles%rowtype;
  v_permissions jsonb;
  v_platform_role text;
begin
  select * into v_membership
  from public.company_memberships m
  where m.company_id = p_company
    and m.user_id = auth.uid()
    and m.status = 'active'
  limit 1;

  if not found then
    raise exception 'You are not an active member of this organization';
  end if;

  if v_membership.role_id is not null then
    select * into v_role from public.company_roles where id = v_membership.role_id;
    select coalesce(jsonb_agg(jsonb_build_object(
             'key', crp.permission_key, 'scope', crp.scope_level)
             order by crp.permission_key), '[]'::jsonb)
      into v_permissions
    from public.company_role_permissions crp
    where crp.role_id = v_membership.role_id;
  else
    v_permissions := '[]'::jsonb;
  end if;

  select p.platform_role into v_platform_role from public.profiles p where p.id = auth.uid();

  return jsonb_build_object(
    'company_id', p_company,
    'role_key', coalesce(v_role.role_key, v_membership.role),
    'role_label', coalesce(v_role.label, v_membership.role),
    'role_rank', v_role.rank,
    'permissions', v_permissions,
    'platform_role', v_platform_role
  );
end;
$$;

create or replace function public.switch_organization(p_company uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_status text;
begin
  select c.status into v_status from public.companies c where c.id = p_company;
  if v_status is null then
    raise exception 'Organization not found';
  end if;
  if v_status <> 'active' then
    raise exception 'This organization is not active';
  end if;
  return public.my_role_context(p_company);
end;
$$;

-- ---------------------------------------------------------------------------
-- 8. Role management RPCs (server-side authorization)
-- ---------------------------------------------------------------------------
create or replace function private.is_company_owner(p_company uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.company_memberships m
    join public.company_roles r on r.id = m.role_id
    where m.company_id = p_company
      and m.user_id = p_user
      and m.status = 'active'
      and r.role_key = 'owner'
  ) or exists (
    select 1 from public.company_memberships m
    where m.company_id = p_company
      and m.user_id = p_user
      and m.status = 'active'
      and m.role in ('owner', 'company_owner')
  );
$$;

create or replace function public.company_save_role(
  p_company uuid,
  p_role_id uuid default null,
  p_role_key text default null,
  p_label text default null,
  p_rank integer default null,
  p_permissions jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role public.company_roles%rowtype;
  v_actor_rank integer;
  v_key text;
begin
  if not (private.has_permission(p_company, 'role.manage')
          or private.has_permission(p_company, 'configure')) then
    raise exception 'You do not have permission to manage roles';
  end if;

  select r.rank into v_actor_rank
  from public.company_memberships m
  join public.company_roles r on r.id = m.role_id
  where m.company_id = p_company and m.user_id = auth.uid() and m.status = 'active';

  if p_role_id is null then
    v_key := coalesce(nullif(btrim(p_role_key), ''), nullif(p_role_key, ''));
    if v_key is null or v_key !~ '^[a-z][a-z0-9_]{1,40}$' then
      raise exception 'Invalid role key';
    end if;
    if p_label is null or length(btrim(p_label)) < 1 then
      raise exception 'Role label is required';
    end if;
    if p_rank is null or p_rank < 0 or p_rank > 1000 then
      raise exception 'Role rank is required';
    end if;
    if v_actor_rank is not null and p_rank < v_actor_rank then
      raise exception 'Cannot create a role with higher authority than your own';
    end if;
    insert into public.company_roles
      (company_id, role_key, label, rank, approval_authority, is_system, permissions)
    values (p_company, v_key, btrim(p_label), p_rank, false, false,
            coalesce(p_permissions, '{}'::jsonb))
    returning * into v_role;
  else
    select * into v_role from public.company_roles
    where id = p_role_id and company_id = p_company;
    if not found then
      raise exception 'Role not found in this organization';
    end if;
    if p_rank is not null and p_rank is distinct from v_role.rank then
      if v_actor_rank is not null and p_rank < v_actor_rank then
        raise exception 'Cannot assign a rank with higher authority than your own';
      end if;
    end if;
    update public.company_roles
       set label = coalesce(nullif(btrim(p_label), ''), label),
           rank = coalesce(p_rank, rank),
           permissions = case
             when p_permissions is null then permissions
             else p_permissions end,
           updated_at = now()
     where id = v_role.id
    returning * into v_role;
  end if;

  -- Normalize the JSONB permission map into scoped rows. Accepts either an
  -- array of {key, scope} or an object {key: true|false|scope}. An empty array
  -- clears both the normalized rows and the JSONB map.
  if p_permissions is null then
    -- Label/rank-only update: leave the permission set untouched.
    null;
  elsif p_permissions = '[]'::jsonb then
    update public.company_roles set permissions = '{}'::jsonb where id = v_role.id;
    delete from public.company_role_permissions where role_id = v_role.id;
  elsif jsonb_typeof(p_permissions) = 'array' then
    delete from public.company_role_permissions where role_id = v_role.id;
    insert into public.company_role_permissions (role_id, permission_key, scope_level)
    select v_role.id, item ->> 'key',
           case when item ->> 'scope' in ('own','team','department','organization')
                then item ->> 'scope' else 'organization' end
    from jsonb_array_elements(p_permissions) item
    where exists (select 1 from public.permissions p
                  where p.permission_key = item ->> 'key' and p.scope = 'company')
    on conflict (role_id, permission_key) do update set scope_level = excluded.scope_level;
  elsif jsonb_typeof(p_permissions) = 'object' then
    delete from public.company_role_permissions where role_id = v_role.id;
    insert into public.company_role_permissions (role_id, permission_key, scope_level)
    select v_role.id, e.key,
           case when e.value::text in ('"own"','"team"','"department"','"organization"')
                then trim(both '"' from e.value::text) else 'organization' end
    from jsonb_each(p_permissions) e
    where e.value::text in ('true','"own"','"team"','"department"','"organization"')
      and exists (select 1 from public.permissions p
                  where p.permission_key = e.key and p.scope = 'company')
    on conflict (role_id, permission_key) do update set scope_level = excluded.scope_level;
  end if;

  perform private.log_company_action(
    p_company, 'role_saved', 'company_roles', v_role.id,
    jsonb_build_object('role_key', v_role.role_key, 'label', v_role.label, 'rank', v_role.rank));

  return v_role.id;
end;
$$;

create or replace function public.company_delete_role(p_company uuid, p_role_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role public.company_roles%rowtype;
begin
  if not (private.has_permission(p_company, 'role.manage')
          or private.has_permission(p_company, 'configure')) then
    raise exception 'You do not have permission to manage roles';
  end if;
  select * into v_role from public.company_roles
  where id = p_role_id and company_id = p_company;
  if not found then raise exception 'Role not found'; end if;
  if v_role.is_system then raise exception 'System roles cannot be deleted'; end if;
  if exists (select 1 from public.company_memberships
             where company_id = p_company and role_id = p_role_id) then
    raise exception 'Role is assigned to members and cannot be deleted';
  end if;
  delete from public.company_roles where id = p_role_id;
  perform private.log_company_action(p_company, 'role_deleted', 'company_roles', p_role_id,
    jsonb_build_object('role_key', v_role.role_key));
end;
$$;

create or replace function public.company_assign_member_role(
  p_company uuid,
  p_user uuid,
  p_role_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_role public.company_roles%rowtype;
  v_actor_rank integer;
  v_current_key text;
  v_legacy text;
  v_owner_count integer;
begin
  if not (private.has_permission(p_company, 'role.manage')
          or private.has_permission(p_company, 'employee.update')
          or private.has_permission(p_company, 'configure')) then
    raise exception 'You do not have permission to assign roles';
  end if;

  if not exists (select 1 from public.company_memberships
                 where company_id = p_company and user_id = p_user) then
    raise exception 'User is not a member of this organization';
  end if;

  select * into v_role from public.company_roles
  where id = p_role_id and company_id = p_company and active;
  if not found then raise exception 'Role not found or inactive'; end if;

  select r.rank into v_actor_rank
  from public.company_memberships m
  join public.company_roles r on r.id = m.role_id
  where m.company_id = p_company and m.user_id = auth.uid() and m.status = 'active';

  if v_actor_rank is not null and v_role.rank < v_actor_rank then
    raise exception 'Cannot assign a role with higher authority than your own';
  end if;

  if v_role.role_key = 'owner' then
    if not exists (
      select 1 from public.profiles p
      where p.id = auth.uid()
        and (p.platform_role = 'owner' or p.is_platform_admin)
    ) and not private.is_company_owner(p_company) then
      raise exception 'Only a Company Owner can assign the owner role';
    end if;
  end if;

  select r.role_key into v_current_key
  from public.company_memberships m
  join public.company_roles r on r.id = m.role_id
  where m.company_id = p_company and m.user_id = p_user;

  if v_current_key = 'owner' and v_role.role_key <> 'owner' then
    select count(*) into v_owner_count
    from public.company_memberships m
    join public.company_roles r on r.id = m.role_id
    where m.company_id = p_company and r.role_key = 'owner' and m.status = 'active';
    if v_owner_count <= 1 then
      raise exception 'Cannot remove the last Company Owner';
    end if;
  end if;

  v_legacy := case v_role.role_key
    when 'owner' then 'company_owner'
    when 'admin' then 'company_admin'
    when 'hr' then 'hr_admin'
    when 'associate' then 'employee'
    else v_role.role_key end;

  update public.company_memberships
     set role_id = v_role.id, role = v_legacy
   where company_id = p_company and user_id = p_user;

  perform private.log_company_action(
    p_company, 'member_role_assigned', 'company_memberships', p_user,
    jsonb_build_object('role_id', v_role.id, 'role_key', v_role.role_key));
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. Platform role assignment
-- ---------------------------------------------------------------------------
create or replace function public.platform_user_directory()
returns table (
  user_id uuid,
  email text,
  full_name text,
  platform_role text,
  is_platform_admin boolean,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (private.has_platform_permission('platform.user.manage')
          or private.has_platform_permission('platform.audit.view')) then
    raise exception 'You do not have permission to view platform users';
  end if;
  return query
    select p.id, u.email, p.full_name, p.platform_role,
           coalesce(p.is_platform_admin, false), p.created_at
    from public.profiles p
    left join auth.users u on u.id = p.id
    order by p.created_at;
end;
$$;

create or replace function public.platform_assign_role(p_user uuid, p_role text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor_role text;
begin
  if not private.has_platform_permission('platform.user.manage') then
    raise exception 'You do not have permission to assign platform roles';
  end if;

  select p.platform_role into v_actor_role from public.profiles p where p.id = auth.uid();
  if p_role in ('owner') and v_actor_role is distinct from 'owner' then
    raise exception 'Only the platform owner can assign the owner role';
  end if;
  if p_role is not null and p_role not in (
    'owner', 'super_admin', 'platform_admin', 'customer_support',
    'security_auditor', 'developer', 'finance_admin') then
    raise exception 'Unknown platform role';
  end if;

  update public.profiles
     set platform_role = p_role,
         is_platform_admin = (p_role is not null)
   where id = p_user;
  if not found then raise exception 'User not found'; end if;

  perform private.log_platform_action(
    'platform_role_assigned', null, p_user, jsonb_build_object('role', p_role));
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. Grants
-- ---------------------------------------------------------------------------
revoke execute on function public.my_organizations() from public, anon;
revoke execute on function public.my_role_context(uuid) from public, anon;
revoke execute on function public.switch_organization(uuid) from public, anon;
revoke execute on function public.company_save_role(uuid, uuid, text, text, integer, jsonb) from public, anon;
revoke execute on function public.company_delete_role(uuid, uuid) from public, anon;
revoke execute on function public.company_assign_member_role(uuid, uuid, uuid) from public, anon;
revoke execute on function public.platform_user_directory() from public, anon;
revoke execute on function public.platform_assign_role(uuid, text) from public, anon;

grant execute on function public.my_organizations() to authenticated, service_role;
grant execute on function public.my_role_context(uuid) to authenticated, service_role;
grant execute on function public.switch_organization(uuid) to authenticated, service_role;
grant execute on function public.company_save_role(uuid, uuid, text, text, integer, jsonb) to authenticated, service_role;
grant execute on function public.company_delete_role(uuid, uuid) to authenticated, service_role;
grant execute on function public.company_assign_member_role(uuid, uuid, uuid) to authenticated, service_role;
grant execute on function public.platform_user_directory() to authenticated, service_role;
grant execute on function public.platform_assign_role(uuid, text) to authenticated, service_role;

commit;

-- Verification (read-only):
-- select count(*) from public.permissions where scope = 'company';
-- select company_id, role_key, label, rank from public.company_roles order by company_id, rank;
-- select role_key, count(*) from public.company_role_permissions
--   join public.company_roles r on r.id = company_role_permissions.role_id
--   group by role_key order by role_key;
-- select * from public.my_organizations();
-- select public.my_role_context('<company-uuid>');
