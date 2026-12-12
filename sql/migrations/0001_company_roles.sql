-- Daily Kharcha — migration 0001: configurable company roles
--
-- Adds a per-company role catalogue with rank, approval authority and a JSON
-- permission set. Existing company_memberships.role text values are preserved
-- and backfilled to role_id for backward compatibility.
--
-- Default hierarchy seeded per company (decreasing authority, as requested):
--   Company Owner (0) > Admin (10) > HR (20) > Director (30) >
--   Managing Director (40) > Vice President (50) > Senior Manager (60) >
--   Manager (70) > Dy Manager (80) > Associate (90)
--
-- Rank: lower number = higher authority. Ranks are unique per company so
-- approval routing is deterministic.
--
-- REVIEW BEFORE APPLYING. Idempotent where PostgreSQL allows.
-- Apply in the Supabase SQL editor inside a transaction; verify at the end.

begin;

create schema if not exists private;

-- ---------------------------------------------------------------------------
-- Role catalogue
-- ---------------------------------------------------------------------------
create table if not exists public.company_roles (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  role_key text not null check (role_key ~ '^[a-z][a-z0-9_]{1,40}$'),
  label text not null check (length(btrim(label)) between 1 and 80),
  rank integer not null check (rank between 0 and 1000),
  approval_authority boolean not null default false,
  is_system boolean not null default false,
  permissions jsonb not null default '{}'::jsonb,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_id, role_key),
  unique (company_id, rank)
);

comment on table public.company_roles is
  'Per-company configurable roles. rank: lower = higher authority. permissions keys: admin_panel, employees, expense_approve, leave_approve, finance, itc_review, exports, configure, notifications, max_approval_amount.';

alter table public.company_memberships
  add column if not exists role_id uuid references public.company_roles(id) on delete restrict;

create index if not exists company_memberships_role_id_idx
  on public.company_memberships(role_id);

-- ---------------------------------------------------------------------------
-- Permission helpers (private schema: not exposed through PostgREST)
-- ---------------------------------------------------------------------------
create or replace function private.is_company_member(p_company uuid, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.company_memberships m
    where m.company_id = p_company
      and m.user_id = p_user
      and m.status = 'active'
  );
$$;

create or replace function private.has_permission(p_company uuid, p_key text, p_user uuid default auth.uid())
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select case
      when m.role_id is not null then coalesce((r.permissions ->> p_key)::boolean, false)
      when m.role in ('company_owner', 'owner') then true
      when m.role = 'company_admin' then p_key in (
        'admin_panel', 'employees', 'expense_approve', 'leave_approve',
        'finance', 'itc_review', 'exports', 'configure', 'notifications'
      )
      when m.role = 'hr_admin' then p_key in (
        'admin_panel', 'employees', 'expense_approve', 'leave_approve', 'notifications'
      )
      when m.role = 'manager' then p_key in ('expense_approve', 'leave_approve')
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

create or replace function private.role_label(p_company uuid, p_role_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select r.label
  from public.company_roles r
  where r.company_id = p_company and r.id = p_role_id;
$$;

-- ---------------------------------------------------------------------------
-- Default role seeding
-- ---------------------------------------------------------------------------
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
     '{"admin_panel":true,"employees":true,"expense_approve":true,"leave_approve":true,"finance":true,"itc_review":true,"exports":true,"configure":true,"notifications":true,"max_approval_amount":null}'),
    ('admin', 'Admin', 10, true, true,
     '{"admin_panel":true,"employees":true,"expense_approve":true,"leave_approve":true,"finance":true,"itc_review":true,"exports":true,"configure":true,"notifications":true,"max_approval_amount":null}'),
    ('hr', 'HR', 20, true, true,
     '{"admin_panel":true,"employees":true,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":true,"max_approval_amount":null}'),
    ('director', 'Director', 30, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}'),
    ('managing_director', 'Managing Director', 40, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}'),
    ('vice_president', 'Vice President', 50, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}'),
    ('senior_manager', 'Senior Manager', 60, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}'),
    ('manager', 'Manager', 70, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}'),
    ('deputy_manager', 'Dy Manager', 80, true, false,
     '{"admin_panel":false,"employees":false,"expense_approve":true,"leave_approve":true,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}'),
    ('associate', 'Associate', 90, false, false,
     '{"admin_panel":false,"employees":false,"expense_approve":false,"leave_approve":false,"finance":false,"itc_review":false,"exports":false,"configure":false,"notifications":false,"max_approval_amount":null}')
  ) as v(role_key, label, rank, approval_authority, is_system, permissions)
  on conflict (company_id, role_key) do nothing;
$$;

create or replace function private.seed_company_roles_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform private.seed_company_roles(new.id);
  return new;
end;
$$;

drop trigger if exists seed_company_roles_after_insert on public.companies;
create trigger seed_company_roles_after_insert
  after insert on public.companies
  for each row execute function private.seed_company_roles_trigger();

-- Seed every existing company that has no roles yet.
select private.seed_company_roles(c.id)
from public.companies c
where not exists (
  select 1 from public.company_roles r where r.company_id = c.id
);

-- Backfill role_id for existing memberships (legacy text role preserved).
update public.company_memberships m
set role_id = r.id
from public.company_roles r
where m.company_id = r.company_id
  and m.role_id is null
  and r.role_key = case lower(m.role)
    when 'owner' then 'owner'
    when 'company_owner' then 'owner'
    when 'admin' then 'admin'
    when 'company_admin' then 'admin'
    when 'hr' then 'hr'
    when 'hr_admin' then 'hr'
    when 'director' then 'director'
    when 'managing_director' then 'managing_director'
    when 'vice_president' then 'vice_president'
    when 'senior_manager' then 'senior_manager'
    when 'manager' then 'manager'
    when 'deputy_manager' then 'deputy_manager'
    when 'employee' then 'associate'
    when 'associate' then 'associate'
    else null
  end;

-- New memberships created after the backfill (invitations, approvals) also need a
-- role_id. Keep the legacy text role working, and map known legacy names.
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
        when 'director' then 'director'
        when 'managing_director' then 'managing_director'
        when 'vice_president' then 'vice_president'
        when 'senior_manager' then 'senior_manager'
        when 'manager' then 'manager'
        when 'deputy_manager' then 'deputy_manager'
        when 'employee' then 'associate'
        when 'associate' then 'associate'
        else null
      end
    limit 1;
  end if;
  return new;
end;
$$;

drop trigger if exists sync_membership_role_id on public.company_memberships;
create trigger sync_membership_role_id
  before insert or update of role, company_id on public.company_memberships
  for each row execute function private.sync_membership_role_id();

-- ---------------------------------------------------------------------------
-- System-role protection
-- ---------------------------------------------------------------------------
create or replace function private.protect_system_roles()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' and old.is_system then
    raise exception 'System roles cannot be deleted';
  end if;
  if tg_op = 'UPDATE' and old.is_system and new.is_system is distinct from old.is_system then
    raise exception 'The is_system flag cannot be changed';
  end if;
  if tg_op = 'DELETE' then
    return old;
  end if;
  return new;
end;
$$;

drop trigger if exists protect_system_roles on public.company_roles;
create trigger protect_system_roles
  before update or delete on public.company_roles
  for each row execute function private.protect_system_roles();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.company_roles enable row level security;

drop policy if exists company_roles_select on public.company_roles;
create policy company_roles_select on public.company_roles
  for select to authenticated
  using (private.is_company_member(company_id));

drop policy if exists company_roles_insert on public.company_roles;
create policy company_roles_insert on public.company_roles
  for insert to authenticated
  with check (not is_system and private.has_permission(company_id, 'configure'));

drop policy if exists company_roles_update on public.company_roles;
create policy company_roles_update on public.company_roles
  for update to authenticated
  using (private.has_permission(company_id, 'configure'))
  with check (private.has_permission(company_id, 'configure'));

drop policy if exists company_roles_delete on public.company_roles;
create policy company_roles_delete on public.company_roles
  for delete to authenticated
  using (not is_system and private.has_permission(company_id, 'configure'));

grant select on public.company_roles to authenticated;
grant select, insert, update, delete on public.company_roles to service_role;

commit;

-- Verification (read-only):
-- select company_id, count(*) from public.company_roles group by company_id;
-- select m.role, r.role_key, r.label, r.rank
--   from public.company_memberships m left join public.company_roles r on r.id = m.role_id
--   order by r.rank;
