-- Daily Kharcha — migration 0003: platform tenancy, permissions, onboarding
--
-- Requires 0001_company_roles.sql.
--
-- Adds:
--   * platform roles (owner / super_admin / support) + permission catalogue
--   * company profile/onboarding fields and module settings
--   * platform-created company onboarding, initial-admin invitations, audit
--   * platform-scoped RPCs (all SECURITY DEFINER, permission-checked)
--
-- The LOCKED self-signup / employee invitation flow is not modified. Platform
-- onboarding uses new tables and RPCs only.
--
-- REVIEW BEFORE APPLYING. Additive only.

begin;

-- ---------------------------------------------------------------------------
-- Permission catalogue
-- ---------------------------------------------------------------------------
create table if not exists public.permissions (
  permission_key text primary key,
  scope text not null check (scope in ('platform', 'company')),
  label text not null,
  description text,
  created_at timestamptz not null default now()
);

insert into public.permissions (permission_key, scope, label) values
  ('company.create', 'platform', 'Create companies'),
  ('company.update', 'platform', 'Update companies'),
  ('company.view', 'platform', 'View company metadata'),
  ('company.suspend', 'platform', 'Suspend or deactivate companies'),
  ('company.activate', 'platform', 'Activate companies'),
  ('company.module.manage', 'platform', 'Manage company module availability'),
  ('subscription.manage', 'platform', 'Manage plans and trials'),
  ('platform.user.manage', 'platform', 'Manage platform users'),
  ('platform.audit.view', 'platform', 'View platform audit logs'),
  ('platform.settings.manage', 'platform', 'Manage platform settings'),
  ('employee.create', 'company', 'Add employees'),
  ('employee.update', 'company', 'Update employees'),
  ('employee.deactivate', 'company', 'Deactivate employees'),
  ('department.manage', 'company', 'Manage departments'),
  ('hierarchy.manage', 'company', 'Manage reporting hierarchy'),
  ('expense.view', 'company', 'View expenses'),
  ('expense.approve', 'company', 'Approve expenses'),
  ('leave.approve', 'company', 'Approve leave'),
  ('salary.view', 'company', 'View salary'),
  ('salary.manage', 'company', 'Manage salary'),
  ('reports.export', 'company', 'Export reports'),
  ('settings.manage', 'company', 'Manage company settings'),
  ('itc.review', 'company', 'Review GST ITC'),
  ('notification.manage', 'company', 'Manage notifications')
on conflict (permission_key) do nothing;

create table if not exists public.company_role_permissions (
  role_id uuid not null references public.company_roles(id) on delete cascade,
  permission_key text not null references public.permissions(permission_key) on delete cascade,
  granted_by uuid references auth.users(id),
  granted_at timestamptz not null default now(),
  primary key (role_id, permission_key)
);

-- Mirror the JSONB permissions from 0001 into normalized rows.
insert into public.company_role_permissions (role_id, permission_key)
select r.id, p.permission_key
from public.company_roles r
cross join public.permissions p
where p.scope = 'company'
  and coalesce((r.permissions ->> p.permission_key)::boolean, false)
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Platform roles
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists platform_role text;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'profiles_platform_role_chk') then
    alter table public.profiles
      add constraint profiles_platform_role_chk
      check (platform_role is null or platform_role in ('owner', 'super_admin', 'support'));
  end if;
end $$;

update public.profiles
   set platform_role = 'owner'
 where is_platform_admin is true and platform_role is null;

create table if not exists public.platform_role_permissions (
  role_key text not null check (role_key in ('owner', 'super_admin', 'support')),
  permission_key text not null references public.permissions(permission_key) on delete cascade,
  primary key (role_key, permission_key)
);

insert into public.platform_role_permissions (role_key, permission_key)
select v.role_key, p.permission_key
from (values
  ('owner'), ('super_admin'), ('support')
) as v(role_key)
cross join public.permissions p
where p.scope = 'platform'
  and (
    v.role_key = 'owner'
    or (v.role_key = 'super_admin' and p.permission_key <> 'platform.settings.manage')
    or (v.role_key = 'support' and p.permission_key in ('company.view', 'platform.audit.view'))
  )
on conflict do nothing;

create or replace function private.has_platform_permission(p_key text, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select case
      when p.platform_role = 'owner' then true
      when p.platform_role is null then coalesce(p.is_platform_admin, false)
      else exists (
        select 1 from public.platform_role_permissions prp
        where prp.role_key = p.platform_role and prp.permission_key = p_key
      )
    end
    from public.profiles p
    where p.id = p_user
    limit 1
  ), false);
$$;

-- ---------------------------------------------------------------------------
-- Company profile and lifecycle
-- ---------------------------------------------------------------------------
alter table public.companies
  add column if not exists organization_code text,
  add column if not exists registered_email text,
  add column if not exists contact_number text,
  add column if not exists address text,
  add column if not exists logo_url text,
  add column if not exists onboarding_status text,
  add column if not exists status_reason text,
  add column if not exists status_changed_at timestamptz,
  add column if not exists status_changed_by uuid references auth.users(id),
  add column if not exists created_by_platform uuid references auth.users(id),
  add column if not exists approved_at timestamptz,
  add column if not exists activated_at timestamptz;

update public.companies
   set onboarding_status = case
     when status = 'active' then 'active'
     when status = 'pending' then 'pending_onboarding'
     when status = 'rejected' then 'deactivated'
     when status = 'suspended' then 'suspended'
     when status = 'expired' then 'expired'
     else 'active'
   end;

alter table public.companies alter column onboarding_status set default 'active';
alter table public.companies alter column onboarding_status set not null;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'companies_onboarding_status_chk') then
    alter table public.companies
      add constraint companies_onboarding_status_chk
      check (onboarding_status in ('pending_onboarding', 'pending_activation', 'active',
                                   'suspended', 'expired', 'deactivated'));
  end if;
end $$;

create unique index if not exists companies_organization_code_uidx
  on public.companies (upper(organization_code))
  where organization_code is not null;

create table if not exists public.company_module_settings (
  company_id uuid not null references public.companies(id) on delete cascade,
  module_key text not null,
  enabled boolean not null default true,
  limits jsonb not null default '{}'::jsonb,
  updated_by uuid references auth.users(id),
  updated_at timestamptz not null default now(),
  primary key (company_id, module_key)
);

create table if not exists public.company_onboarding_steps (
  company_id uuid not null references public.companies(id) on delete cascade,
  step_key text not null,
  status text not null default 'pending' check (status in ('pending', 'completed', 'skipped')),
  completed_at timestamptz,
  completed_by uuid references auth.users(id),
  notes text,
  primary key (company_id, step_key)
);

insert into public.company_module_settings (company_id, module_key, enabled)
select c.id, m.module_key, true
from public.companies c
cross join (values
  ('expenses'), ('attendance'), ('leave'), ('salary'), ('assets'), ('samples'),
  ('orders'), ('gps'), ('gst'), ('wallet'), ('exports'), ('notifications')
) as m(module_key)
on conflict do nothing;

insert into public.company_onboarding_steps (company_id, step_key)
select c.id, s.step_key
from public.companies c
cross join (values
  ('admin_activated'), ('logo_set'), ('departments_created'), ('designations_created'),
  ('first_employee_invited'), ('approval_workflow_configured'), ('attendance_settings_set')
) as s(step_key)
on conflict do nothing;

-- ---------------------------------------------------------------------------
-- Platform invitations and audit
-- ---------------------------------------------------------------------------
create table if not exists public.platform_company_invitations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  email text not null,
  role_key text not null default 'admin',
  token_hash text not null unique,
  status text not null default 'pending' check (status in ('pending', 'accepted', 'expired', 'revoked')),
  expires_at timestamptz not null,
  invited_by uuid not null references auth.users(id),
  accepted_by uuid references auth.users(id),
  accepted_at timestamptz,
  created_at timestamptz not null default now()
);

create index if not exists platform_company_invitations_company_idx
  on public.platform_company_invitations (company_id, status);

create table if not exists public.platform_audit_logs (
  id bigserial primary key,
  actor_id uuid references auth.users(id),
  action text not null,
  target_company_id uuid references public.companies(id) on delete set null,
  target_user_id uuid references auth.users(id) on delete set null,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists platform_audit_logs_company_idx
  on public.platform_audit_logs (target_company_id, created_at desc);

create or replace function private.log_platform_action(
  p_action text,
  p_company uuid default null,
  p_user uuid default null,
  p_detail jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.platform_audit_logs (actor_id, action, target_company_id, target_user_id, detail)
  values (auth.uid(), p_action, p_company, p_user, coalesce(p_detail, '{}'::jsonb));
$$;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.permissions enable row level security;
alter table public.company_role_permissions enable row level security;
alter table public.platform_role_permissions enable row level security;
alter table public.company_module_settings enable row level security;
alter table public.company_onboarding_steps enable row level security;
alter table public.platform_company_invitations enable row level security;
alter table public.platform_audit_logs enable row level security;

drop policy if exists permissions_select on public.permissions;
create policy permissions_select on public.permissions
  for select to authenticated using (true);

drop policy if exists platform_role_permissions_select on public.platform_role_permissions;
create policy platform_role_permissions_select on public.platform_role_permissions
  for select to authenticated using (true);

drop policy if exists company_role_permissions_select on public.company_role_permissions;
create policy company_role_permissions_select on public.company_role_permissions
  for select to authenticated
  using (exists (
    select 1 from public.company_roles r
    where r.id = company_role_permissions.role_id
      and private.is_company_member(r.company_id)
  ));

drop policy if exists company_role_permissions_write on public.company_role_permissions;
create policy company_role_permissions_write on public.company_role_permissions
  for all to authenticated
  using (exists (
    select 1 from public.company_roles r
    where r.id = company_role_permissions.role_id
      and private.has_permission(r.company_id, 'configure')
  ))
  with check (exists (
    select 1 from public.company_roles r
    where r.id = company_role_permissions.role_id
      and private.has_permission(r.company_id, 'configure')
  ));

drop policy if exists company_module_settings_select on public.company_module_settings;
create policy company_module_settings_select on public.company_module_settings
  for select to authenticated using (private.is_company_member(company_id));

drop policy if exists company_onboarding_steps_select on public.company_onboarding_steps;
create policy company_onboarding_steps_select on public.company_onboarding_steps
  for select to authenticated using (private.is_company_member(company_id));

drop policy if exists platform_audit_logs_select on public.platform_audit_logs;
create policy platform_audit_logs_select on public.platform_audit_logs
  for select to authenticated
  using (private.has_platform_permission('platform.audit.view'));

-- Platform invitations are RPC-only; no direct policies.
revoke all on public.platform_company_invitations from authenticated, anon;
grant all on public.platform_company_invitations to service_role;

revoke insert, update, delete on public.company_module_settings from authenticated, anon;
revoke insert, update, delete on public.company_onboarding_steps from authenticated, anon;
revoke insert, update, delete on public.platform_audit_logs from authenticated, anon;
grant select on public.company_module_settings, public.company_onboarding_steps to authenticated;
grant all on public.company_module_settings, public.company_onboarding_steps,
  public.platform_audit_logs to service_role;

-- ---------------------------------------------------------------------------
-- Platform RPCs
-- ---------------------------------------------------------------------------
create or replace function public.platform_create_company(
  p_company_name text,
  p_org_code text default null,
  p_registered_email text default null,
  p_contact_number text default null,
  p_address text default null,
  p_modules jsonb default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_company uuid;
  v_code text;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if not private.has_platform_permission('company.create') then
    raise exception 'Not allowed to create companies';
  end if;
  if p_company_name is null or length(btrim(p_company_name)) < 2 then
    raise exception 'Company name is required';
  end if;

  v_code := nullif(upper(btrim(coalesce(p_org_code, ''))), '');
  if v_code is not null and v_code !~ '^[A-Z0-9][A-Z0-9-]{2,19}$' then
    raise exception 'Organization code must be 3-20 letters, digits or hyphens';
  end if;
  if v_code is not null and exists (
    select 1 from public.companies c where upper(c.organization_code) = v_code
  ) then
    raise exception 'Organization code already in use';
  end if;

  insert into public.companies
    (company_name, contact_name, contact_email, contact_mobile, address,
     organization_code, registered_email, contact_number,
     status, onboarding_status, created_by_platform)
  values
    (btrim(p_company_name), '', coalesce(btrim(p_registered_email), ''),
     nullif(btrim(p_contact_number), ''), nullif(btrim(p_address), ''),
     v_code, nullif(lower(btrim(p_registered_email)), ''), nullif(btrim(p_contact_number), ''),
     'pending', 'pending_onboarding', v_uid)
  returning id into v_company;

  insert into public.company_module_settings (company_id, module_key, enabled)
  select v_company, m.module_key,
         coalesce((p_modules ->> m.module_key)::boolean, true)
  from (values
    ('expenses'), ('attendance'), ('leave'), ('salary'), ('assets'), ('samples'),
    ('orders'), ('gps'), ('gst'), ('wallet'), ('exports'), ('notifications')
  ) as m(module_key)
  on conflict do nothing;

  insert into public.company_onboarding_steps (company_id, step_key)
  select v_company, s.step_key
  from (values
    ('admin_activated'), ('logo_set'), ('departments_created'), ('designations_created'),
    ('first_employee_invited'), ('approval_workflow_configured'), ('attendance_settings_set')
  ) as s(step_key)
  on conflict do nothing;

  perform private.log_platform_action('company.create', v_company, null,
    jsonb_build_object('company_name', p_company_name, 'org_code', v_code));
  return v_company;
end;
$$;

create or replace function public.platform_invite_company_admin(p_company uuid, p_email text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_token text;
  v_id uuid;
  v_expires timestamptz := now() + interval '7 days';
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if not private.has_platform_permission('company.update') then
    raise exception 'Not allowed to invite company administrators';
  end if;
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'Valid email required'; end if;
  if not exists (select 1 from public.companies c where c.id = p_company) then
    raise exception 'Company not found';
  end if;

  update public.platform_company_invitations
     set status = 'revoked'
   where company_id = p_company and lower(email) = v_email and status = 'pending';

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.platform_company_invitations
    (company_id, email, role_key, token_hash, status, expires_at, invited_by)
  values
    (p_company, v_email, 'admin', md5(v_token), 'pending', v_expires, v_uid)
  returning id into v_id;

  perform private.log_platform_action('company.admin.invite', p_company, null,
    jsonb_build_object('email', v_email, 'invitation_id', v_id));

  return jsonb_build_object(
    'invitation_id', v_id,
    'token', v_token,
    'email', v_email,
    'expires_at', v_expires
  );
end;
$$;

create or replace function public.accept_platform_company_invitation(p_invitation_id uuid, p_token text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_inv public.platform_company_invitations%rowtype;
  v_role uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  select lower(email) into v_email from auth.users where id = v_uid;
  if v_email is null then raise exception 'Signed-in account email unavailable'; end if;

  select * into v_inv
    from public.platform_company_invitations
   where id = p_invitation_id
   for update;
  if not found then raise exception 'Invitation not found'; end if;
  if v_inv.status <> 'pending' then raise exception 'Invitation is no longer valid'; end if;
  if v_inv.expires_at < now() then
    update public.platform_company_invitations set status = 'expired' where id = v_inv.id;
    raise exception 'Invitation has expired';
  end if;
  if md5(coalesce(p_token, '')) <> v_inv.token_hash then raise exception 'Invitation token is invalid'; end if;
  if lower(v_inv.email) <> v_email then raise exception 'Sign in with the invited email address'; end if;

  select r.id into v_role
    from public.company_roles r
   where r.company_id = v_inv.company_id and r.role_key = 'admin' and r.active;
  if v_role is null then raise exception 'Company admin role is not configured'; end if;

  if exists (
    select 1 from public.company_memberships m
    where m.company_id = v_inv.company_id and m.user_id = v_uid
  ) then
    update public.company_memberships
       set role = 'company_admin', role_id = v_role, status = 'active'
     where company_id = v_inv.company_id and user_id = v_uid;
  else
    insert into public.company_memberships (company_id, user_id, role, role_id, status)
    values (v_inv.company_id, v_uid, 'company_admin', v_role, 'active');
  end if;

  update public.platform_company_invitations
     set status = 'accepted', accepted_by = v_uid, accepted_at = now()
   where id = v_inv.id;

  update public.company_onboarding_steps
     set status = 'completed', completed_at = now(), completed_by = v_uid
   where company_id = v_inv.company_id and step_key = 'admin_activated';

  update public.companies
     set onboarding_status = 'pending_activation', status_changed_at = now(), status_changed_by = v_uid
   where id = v_inv.company_id and onboarding_status = 'pending_onboarding';

  perform private.log_platform_action('company.admin.accept', v_inv.company_id, v_uid,
    jsonb_build_object('invitation_id', v_inv.id));
  return v_inv.company_id;
end;
$$;

create or replace function public.platform_set_company_status(
  p_company uuid,
  p_status text,
  p_reason text default null
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_status not in ('pending_onboarding', 'pending_activation', 'active', 'suspended', 'expired', 'deactivated') then
    raise exception 'Invalid company status';
  end if;
  if p_status in ('active', 'pending_activation') then
    if not private.has_platform_permission('company.activate') then raise exception 'Not allowed'; end if;
  elsif not private.has_platform_permission('company.suspend') then
    raise exception 'Not allowed';
  end if;

  update public.companies
     set onboarding_status = p_status,
         status_reason = nullif(btrim(coalesce(p_reason, '')), ''),
         status_changed_at = now(),
         status_changed_by = v_uid,
         activated_at = case when p_status = 'active' then now() else activated_at end
   where id = p_company;
  if not found then raise exception 'Company not found'; end if;

  -- Mirror only legacy-safe values; existing status may be an enum or CHECK.
  if p_status in ('pending_activation', 'pending_onboarding') then
    begin
      update public.companies set status = 'pending' where id = p_company;
    exception when others then null;
    end;
  elsif p_status = 'active' then
    begin
      update public.companies set status = 'active' where id = p_company;
    exception when others then null;
    end;
  end if;

  perform private.log_platform_action('company.status', p_company, null,
    jsonb_build_object('status', p_status, 'reason', p_reason));
end;
$$;

create or replace function public.platform_set_module(
  p_company uuid, p_module text, p_enabled boolean
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not private.has_platform_permission('company.module.manage') then
    raise exception 'Not allowed to manage modules';
  end if;
  if p_module is null or length(btrim(p_module)) < 2 then raise exception 'Invalid module'; end if;
  insert into public.company_module_settings (company_id, module_key, enabled, updated_by, updated_at)
  values (p_company, btrim(p_module), coalesce(p_enabled, true), auth.uid(), now())
  on conflict (company_id, module_key)
  do update set enabled = excluded.enabled, updated_by = excluded.updated_by, updated_at = now();
  perform private.log_platform_action('company.module', p_company, null,
    jsonb_build_object('module', p_module, 'enabled', p_enabled));
end;
$$;

create or replace function public.complete_onboarding_step(p_company uuid, p_step text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not (private.has_permission(p_company, 'configure') or private.has_permission(p_company, 'settings.manage')) then
    raise exception 'Not allowed to update onboarding';
  end if;
  update public.company_onboarding_steps
     set status = 'completed', completed_at = now(), completed_by = auth.uid()
   where company_id = p_company and step_key = p_step;
  if not found then
    insert into public.company_onboarding_steps (company_id, step_key, status, completed_at, completed_by)
    values (p_company, p_step, 'completed', now(), auth.uid())
    on conflict (company_id, step_key) do nothing;
  end if;
end;
$$;

create or replace function public.platform_company_overview()
returns table (
  company_id uuid,
  company_name text,
  organization_code text,
  logo_url text,
  registered_email text,
  contact_number text,
  address text,
  onboarding_status text,
  legacy_status text,
  admin_name text,
  admin_email text,
  employee_count bigint,
  subscription jsonb,
  created_at timestamptz,
  activated_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (private.has_platform_permission('company.view')
          or private.has_platform_permission('platform.audit.view')) then
    raise exception 'Not allowed to view companies';
  end if;

  return query
  select
    c.id,
    c.company_name,
    c.organization_code,
    c.logo_url,
    coalesce(c.registered_email, c.contact_email),
    coalesce(c.contact_number, c.contact_mobile),
    c.address,
    c.onboarding_status,
    c.status::text,
    coalesce(p.full_name, u.email, '—'),
    coalesce(u.email, '—'),
    (select count(*) from public.company_memberships m
      where m.company_id = c.id and m.status = 'active'),
    (select to_jsonb(s) from public.company_subscriptions s
      where s.company_id = c.id order by s.created_at desc limit 1),
    c.created_at,
    c.activated_at
  from public.companies c
  left join auth.users u on u.id = c.owner_user_id
  left join public.profiles p on p.id = c.owner_user_id
  order by c.created_at desc;
end;
$$;

-- ---------------------------------------------------------------------------
-- Grants
-- ---------------------------------------------------------------------------
revoke execute on function public.platform_create_company(text, text, text, text, text, jsonb) from public, anon;
revoke execute on function public.platform_invite_company_admin(uuid, text) from public, anon;
revoke execute on function public.accept_platform_company_invitation(uuid, text) from public, anon;
revoke execute on function public.platform_set_company_status(uuid, text, text) from public, anon;
revoke execute on function public.platform_set_module(uuid, text, boolean) from public, anon;
revoke execute on function public.complete_onboarding_step(uuid, text) from public, anon;
revoke execute on function public.platform_company_overview() from public, anon;

grant execute on function public.platform_create_company(text, text, text, text, text, jsonb) to authenticated, service_role;
grant execute on function public.platform_invite_company_admin(uuid, text) to authenticated, service_role;
grant execute on function public.accept_platform_company_invitation(uuid, text) to authenticated, service_role;
grant execute on function public.platform_set_company_status(uuid, text, text) to authenticated, service_role;
grant execute on function public.platform_set_module(uuid, text, boolean) to authenticated, service_role;
grant execute on function public.complete_onboarding_step(uuid, text) to authenticated, service_role;
grant execute on function public.platform_company_overview() to authenticated, service_role;

commit;

-- Verification (read-only):
-- select count(*) from public.permissions;
-- select company_id, count(*) from public.company_module_settings group by company_id;
-- select company_id, step_key, status from public.company_onboarding_steps limit 20;
-- select public.platform_company_overview();
