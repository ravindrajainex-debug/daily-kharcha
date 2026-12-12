-- Daily Kharcha — migration 0002: multi-level approval workflow (Expenses + Leave)
--
-- Requires 0001_company_roles.sql (role catalogue + private helpers).
--
-- Design notes:
--   * Legacy expenses.status / employee_leave_requests.status are preserved and
--     only set to terminal values (submitted/approved/rejected/draft|pending) so
--     existing screens keep working.
--   * The multi-level state lives in expenses.approval_status and
--     employee_leave_requests.approval_status: 'pending_<role_key>', 'approved',
--     'rejected', 'returned', 'withdrawn'. This avoids assuming whether the
--     legacy status column is text or an enum.
--   * Approval tables are RPC-write-only: direct INSERT/UPDATE/DELETE is revoked.
--   * Rang/evel routing uses company_roles + approval_levels; levels can target a
--     role or a specific user.
--
-- REVIEW BEFORE APPLYING. Idempotent where PostgreSQL allows.

begin;

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
do $$ begin
  create type public.approval_module as enum ('expense', 'leave');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.approval_request_status as enum ('pending', 'approved', 'rejected', 'returned', 'withdrawn');
exception when duplicate_object then null; end $$;

do $$ begin
  create type public.approval_action as enum ('submit', 'approve', 'reject', 'return', 'withdraw', 'pay');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- Workflow definition
-- ---------------------------------------------------------------------------
create table if not exists public.approval_workflows (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  module public.approval_module not null,
  name text not null default 'Default' check (length(btrim(name)) between 1 and 80),
  is_default boolean not null default true,
  require_accounts boolean not null default true,
  min_amount numeric(14,2) check (min_amount is null or min_amount >= 0),
  max_amount numeric(14,2) check (max_amount is null or max_amount >= 0),
  active boolean not null default true,
  created_by uuid references auth.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (min_amount is null or max_amount is null or min_amount <= max_amount),
  unique (company_id, module, name)
);

create unique index if not exists one_default_workflow_per_module
  on public.approval_workflows (company_id, module)
  where is_default and active;

create table if not exists public.approval_levels (
  id uuid primary key default gen_random_uuid(),
  workflow_id uuid not null references public.approval_workflows(id) on delete cascade,
  level_no integer not null check (level_no between 1 and 20),
  role_id uuid references public.company_roles(id) on delete restrict,
  approver_user_id uuid references auth.users(id) on delete cascade,
  amount_limit numeric(14,2) check (amount_limit is null or amount_limit >= 0),
  required boolean not null default true,
  created_at timestamptz not null default now(),
  unique (workflow_id, level_no),
  check ((role_id is not null) <> (approver_user_id is not null))
);

-- ---------------------------------------------------------------------------
-- Requests, history, payments
-- ---------------------------------------------------------------------------
create table if not exists public.approval_requests (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  module public.approval_module not null,
  entity_id uuid not null,
  employee_id uuid not null references auth.users(id),
  workflow_id uuid not null references public.approval_workflows(id) on delete restrict,
  current_level integer not null default 1,
  status public.approval_request_status not null default 'pending',
  amount numeric(14,2),
  revision integer not null default 0,
  submitted_at timestamptz not null default now(),
  last_action_at timestamptz,
  completed_at timestamptz
);

create unique index if not exists one_pending_request_per_entity
  on public.approval_requests (module, entity_id)
  where status = 'pending';

create index if not exists approval_requests_company_pending_idx
  on public.approval_requests (company_id, module, status);
create index if not exists approval_requests_employee_idx
  on public.approval_requests (employee_id, submitted_at desc);

create table if not exists public.approval_history (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.approval_requests(id) on delete cascade,
  company_id uuid not null references public.companies(id) on delete cascade,
  level_no integer not null,
  approver_user_id uuid not null references auth.users(id),
  approver_role_id uuid references public.company_roles(id) on delete set null,
  approver_role_label text,
  action public.approval_action not null,
  from_status text not null,
  to_status text not null,
  remarks text,
  acted_at timestamptz not null default now(),
  check (action not in ('reject', 'return') or (remarks is not null and length(btrim(remarks)) > 0))
);

create index if not exists approval_history_request_idx
  on public.approval_history (request_id, acted_at);

create table if not exists public.expense_payments (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  expense_id uuid not null references public.expenses(id) on delete cascade,
  amount numeric(14,2) not null check (amount > 0),
  method text,
  reference text,
  idempotency_key text not null,
  paid_by uuid not null references auth.users(id),
  paid_at timestamptz not null default now(),
  unique (company_id, idempotency_key)
);

create index if not exists expense_payments_expense_idx
  on public.expense_payments (expense_id, paid_at);

-- ---------------------------------------------------------------------------
-- Extend existing operational tables (additive only)
-- ---------------------------------------------------------------------------
alter table public.expenses
  add column if not exists approval_status text,
  add column if not exists approval_request_id uuid,
  add column if not exists revision integer not null default 0,
  add column if not exists payment_status text not null default 'pending',
  add column if not exists paid_at timestamptz,
  add column if not exists paid_by uuid references auth.users(id);

alter table public.employee_leave_requests
  add column if not exists approval_status text,
  add column if not exists approval_request_id uuid,
  add column if not exists revision integer not null default 0;

do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'expenses_approval_request_fk') then
    alter table public.expenses
      add constraint expenses_approval_request_fk
      foreign key (approval_request_id) references public.approval_requests(id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'leave_approval_request_fk') then
    alter table public.employee_leave_requests
      add constraint leave_approval_request_fk
      foreign key (approval_request_id) references public.approval_requests(id) on delete set null;
  end if;
  if not exists (select 1 from pg_constraint where conname = 'expenses_payment_status_chk') then
    alter table public.expenses
      add constraint expenses_payment_status_chk
      check (payment_status in ('pending', 'partially_paid', 'paid'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'expenses_approval_status_chk') then
    alter table public.expenses
      add constraint expenses_approval_status_chk
      check (approval_status is null or approval_status in ('approved', 'rejected', 'returned', 'withdrawn')
             or left(approval_status, 8) = 'pending_');
  end if;
  if not exists (select 1 from pg_constraint where conname = 'leave_approval_status_chk') then
    alter table public.employee_leave_requests
      add constraint leave_approval_status_chk
      check (approval_status is null or approval_status in ('approved', 'rejected', 'returned', 'withdrawn')
             or left(approval_status, 8) = 'pending_');
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------
alter table public.approval_workflows enable row level security;
alter table public.approval_levels enable row level security;
alter table public.approval_requests enable row level security;
alter table public.approval_history enable row level security;
alter table public.expense_payments enable row level security;

drop policy if exists approval_workflows_select on public.approval_workflows;
create policy approval_workflows_select on public.approval_workflows
  for select to authenticated
  using (private.is_company_member(company_id));

drop policy if exists approval_levels_select on public.approval_levels;
create policy approval_levels_select on public.approval_levels
  for select to authenticated
  using (exists (
    select 1 from public.approval_workflows w
    where w.id = approval_levels.workflow_id
      and private.is_company_member(w.company_id)
  ));

drop policy if exists approval_requests_select on public.approval_requests;
create policy approval_requests_select on public.approval_requests
  for select to authenticated
  using (
    private.is_company_member(company_id)
    and (
      employee_id = auth.uid()
      or private.has_permission(company_id,
           case module when 'expense' then 'expense_approve' else 'leave_approve' end)
    )
  );

drop policy if exists approval_history_select on public.approval_history;
create policy approval_history_select on public.approval_history
  for select to authenticated
  using (exists (
    select 1 from public.approval_requests r
    where r.id = approval_history.request_id
      and private.is_company_member(r.company_id)
      and (
        r.employee_id = auth.uid()
        or private.has_permission(r.company_id,
             case r.module when 'expense' then 'expense_approve' else 'leave_approve' end)
      )
  ));

drop policy if exists expense_payments_select on public.expense_payments;
create policy expense_payments_select on public.expense_payments
  for select to authenticated
  using (
    private.is_company_member(company_id)
    and (
      private.has_permission(company_id, 'finance')
      or exists (
        select 1 from public.expenses e
        where e.id = expense_payments.expense_id and e.user_id = auth.uid()
      )
    )
  );

-- RPC-only writes: keep SELECT for the API, revoke direct writes.
revoke insert, update, delete on public.approval_workflows from authenticated, anon;
revoke insert, update, delete on public.approval_levels from authenticated, anon;
revoke insert, update, delete on public.approval_requests from authenticated, anon;
revoke insert, update, delete on public.approval_history from authenticated, anon;
revoke insert, update, delete on public.expense_payments from authenticated, anon;

grant select on public.approval_workflows, public.approval_levels,
  public.approval_requests, public.approval_history, public.expense_payments
  to authenticated;
grant all on public.approval_workflows, public.approval_levels,
  public.approval_requests, public.approval_history, public.expense_payments
  to service_role;

-- ---------------------------------------------------------------------------
-- RPC: configure a workflow (owner/admin with 'configure')
-- ---------------------------------------------------------------------------
create or replace function public.configure_approval_workflow(
  p_company uuid,
  p_module text,
  p_levels jsonb,
  p_name text default 'Default',
  p_require_accounts boolean default true,
  p_min_amount numeric default null,
  p_max_amount numeric default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_module public.approval_module;
  v_workflow uuid;
  v_el jsonb;
  v_i integer := 0;
  v_role uuid;
  v_user uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if not private.has_permission(p_company, 'configure') then
    raise exception 'You are not allowed to configure approval workflows';
  end if;
  if p_module not in ('expense', 'leave') then raise exception 'Invalid module'; end if;
  v_module := p_module::public.approval_module;

  if p_levels is null or jsonb_typeof(p_levels) <> 'array'
     or jsonb_array_length(p_levels) < 1 or jsonb_array_length(p_levels) > 20 then
    raise exception 'Provide between 1 and 20 approval levels';
  end if;
  if p_min_amount is not null and p_max_amount is not null and p_min_amount > p_max_amount then
    raise exception 'min_amount cannot exceed max_amount';
  end if;

  update public.approval_workflows
     set is_default = false, active = false, updated_at = now()
   where company_id = p_company and module = v_module and is_default and active;

  insert into public.approval_workflows
    (company_id, module, name, is_default, require_accounts, min_amount, max_amount, active, created_by)
  values
    (p_company, v_module, coalesce(nullif(btrim(p_name), ''), 'Default'), true,
     coalesce(p_require_accounts, true), p_min_amount, p_max_amount, true, v_uid)
  returning id into v_workflow;

  for v_el in select value from jsonb_array_elements(p_levels) loop
    v_i := v_i + 1;
    v_role := nullif(v_el ->> 'role_id', '')::uuid;
    v_user := nullif(v_el ->> 'approver_user_id', '')::uuid;

    if (v_role is null) = (v_user is null) then
      raise exception 'Level % must target exactly one role_id or approver_user_id', v_i;
    end if;
    if v_role is not null and not exists (
      select 1 from public.company_roles r
      where r.id = v_role and r.company_id = p_company and r.active
    ) then
      raise exception 'Level % references a role outside this company', v_i;
    end if;
    if v_user is not null and not exists (
      select 1 from public.company_memberships m
      where m.company_id = p_company and m.user_id = v_user and m.status = 'active'
    ) then
      raise exception 'Level % approver is not an active company member', v_i;
    end if;

    insert into public.approval_levels
      (workflow_id, level_no, role_id, approver_user_id, amount_limit, required)
    values
      (v_workflow, v_i, v_role, v_user,
       nullif(v_el ->> 'amount_limit', '')::numeric,
       coalesce((v_el ->> 'required')::boolean, true));
  end loop;

  return v_workflow;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: submit / resubmit
-- ---------------------------------------------------------------------------
create or replace function public.submit_expense_for_approval(p_expense_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_company uuid;
  v_amount numeric(14,2);
  v_status text;
  v_approval text;
  v_revision integer;
  v_workflow uuid;
  v_level public.approval_levels%rowtype;
  v_next_status text;
  v_request uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;

  select company_id, amount, status, approval_status, revision
    into v_company, v_amount, v_status, v_approval, v_revision
    from public.expenses
   where id = p_expense_id and user_id = v_uid
   for update;
  if not found then raise exception 'Expense not found or not yours'; end if;
  if not private.is_company_member(v_company) then raise exception 'Company access denied'; end if;
  if v_status = 'approved' or v_approval = 'approved' then raise exception 'Expense is already approved'; end if;
  if left(coalesce(v_approval, ''), 8) = 'pending_' then raise exception 'Expense is already awaiting approval'; end if;
  if exists (
    select 1 from public.approval_requests r
    where r.module = 'expense' and r.entity_id = p_expense_id and r.status = 'pending'
  ) then raise exception 'An approval request is already open for this expense'; end if;

  select w.id into v_workflow
    from public.approval_workflows w
   where w.company_id = v_company and w.module = 'expense' and w.active
     and (w.min_amount is null or v_amount >= w.min_amount)
     and (w.max_amount is null or v_amount <= w.max_amount)
   order by w.is_default desc, w.max_amount asc nulls last, w.created_at desc
   limit 1;
  if v_workflow is null then
    raise exception 'No active expense approval workflow matches this amount';
  end if;

  select * into v_level
    from public.approval_levels
   where workflow_id = v_workflow
   order by level_no
   limit 1;
  if not found then raise exception 'Approval workflow has no levels'; end if;

  v_next_status := 'pending_' || coalesce(private.role_label(v_company, v_level.role_id), 'approval');

  insert into public.approval_requests
    (company_id, module, entity_id, employee_id, workflow_id, current_level, status, amount, revision)
  values
    (v_company, 'expense', p_expense_id, v_uid, v_workflow, v_level.level_no, 'pending', v_amount, v_revision)
  returning id into v_request;

  update public.expenses
     set approval_status = v_next_status,
         approval_request_id = v_request,
         status = 'submitted'
   where id = p_expense_id;

  insert into public.approval_history
    (request_id, company_id, level_no, approver_user_id, action, from_status, to_status)
  values
    (v_request, v_company, v_level.level_no, v_uid, 'submit', coalesce(v_approval, v_status), v_next_status);

  return v_request;
end;
$$;

create or replace function public.submit_leave_for_approval(p_leave_id uuid)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_company uuid;
  v_status text;
  v_approval text;
  v_revision integer;
  v_workflow uuid;
  v_level public.approval_levels%rowtype;
  v_next_status text;
  v_request uuid;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;

  select company_id, status, approval_status, revision
    into v_company, v_status, v_approval, v_revision
    from public.employee_leave_requests
   where id = p_leave_id and employee_id = v_uid
   for update;
  if not found then raise exception 'Leave request not found or not yours'; end if;
  if not private.is_company_member(v_company) then raise exception 'Company access denied'; end if;
  if v_status = 'approved' or v_approval = 'approved' then raise exception 'Leave is already approved'; end if;
  if left(coalesce(v_approval, ''), 8) = 'pending_' then raise exception 'Leave is already awaiting approval'; end if;
  if exists (
    select 1 from public.approval_requests r
    where r.module = 'leave' and r.entity_id = p_leave_id and r.status = 'pending'
  ) then raise exception 'An approval request is already open for this leave'; end if;

  select w.id into v_workflow
    from public.approval_workflows w
   where w.company_id = v_company and w.module = 'leave' and w.active
   order by w.is_default desc, w.created_at desc
   limit 1;
  if v_workflow is null then
    raise exception 'No active leave approval workflow configured';
  end if;

  select * into v_level
    from public.approval_levels
   where workflow_id = v_workflow
   order by level_no
   limit 1;
  if not found then raise exception 'Approval workflow has no levels'; end if;

  v_next_status := 'pending_' || coalesce(private.role_label(v_company, v_level.role_id), 'approval');

  insert into public.approval_requests
    (company_id, module, entity_id, employee_id, workflow_id, current_level, status, amount, revision)
  values
    (v_company, 'leave', p_leave_id, v_uid, v_workflow, v_level.level_no, 'pending', null, v_revision)
  returning id into v_request;

  update public.employee_leave_requests
     set approval_status = v_next_status,
         approval_request_id = v_request,
         status = 'pending'
   where id = p_leave_id;

  insert into public.approval_history
    (request_id, company_id, level_no, approver_user_id, action, from_status, to_status)
  values
    (v_request, v_company, v_level.level_no, v_uid, 'submit', coalesce(v_approval, v_status), v_next_status);

  return v_request;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: review one level
-- ---------------------------------------------------------------------------
create or replace function public.review_approval(
  p_request_id uuid,
  p_action text,
  p_remarks text default null
)
returns public.approval_requests
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.approval_requests%rowtype;
  v_level public.approval_levels%rowtype;
  v_next public.approval_levels%rowtype;
  v_action public.approval_action;
  v_prev text;
  v_next_status text;
  v_member_role uuid;
  v_member_rank integer;
  v_level_rank integer;
  v_perm text;
  v_has_next boolean := false;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_action not in ('approve', 'reject', 'return') then raise exception 'Invalid approval action'; end if;
  v_action := p_action::public.approval_action;

  select * into v_req from public.approval_requests where id = p_request_id for update;
  if not found then raise exception 'Approval request not found'; end if;
  if v_req.status <> 'pending' then raise exception 'Approval request is not pending'; end if;
  if v_req.employee_id = v_uid then raise exception 'You cannot approve your own request'; end if;
  if not private.is_company_member(v_req.company_id) then raise exception 'Company access denied'; end if;

  select * into v_level
    from public.approval_levels
   where workflow_id = v_req.workflow_id and level_no = v_req.current_level;
  if not found then raise exception 'Approval level not found'; end if;

  v_perm := case v_req.module when 'expense' then 'expense_approve' else 'leave_approve' end;
  if not private.has_permission(v_req.company_id, v_perm) then
    raise exception 'You are not allowed to approve this module';
  end if;

  select m.role_id into v_member_role
    from public.company_memberships m
   where m.company_id = v_req.company_id and m.user_id = v_uid and m.status = 'active'
   limit 1;

  select r.rank into v_member_rank
    from public.company_roles r
   where r.id = v_member_role and r.company_id = v_req.company_id and r.active;
  select r.rank into v_level_rank
    from public.company_roles r
   where r.id = v_level.role_id and r.company_id = v_req.company_id and r.active;

  -- Allowed: the named approver, the exact role, or a higher-ranked role
  -- (lower rank number) covering the level. Never a lower-ranked role.
  if not coalesce(v_level.approver_user_id = v_uid, false)
     and not coalesce(v_level.role_id = v_member_role, false)
     and not (
       v_level.role_id is not null
       and v_member_rank is not null
       and v_level_rank is not null
       and v_member_rank <= v_level_rank
     ) then
    raise exception 'This approval level is assigned to another approver';
  end if;

  if exists (
    select 1 from public.approval_history h
    where h.request_id = v_req.id and h.approver_user_id = v_uid and h.action = 'approve'
  ) then
    raise exception 'You have already approved a level on this request';
  end if;

  if v_action in ('reject', 'return') and (p_remarks is null or length(btrim(p_remarks)) = 0) then
    raise exception 'Remarks are required for rejection or return';
  end if;

  if v_req.module = 'expense' then
    select approval_status into v_prev from public.expenses where id = v_req.entity_id for update;
  else
    select approval_status into v_prev from public.employee_leave_requests where id = v_req.entity_id for update;
  end if;

  select * into v_next
    from public.approval_levels
   where workflow_id = v_req.workflow_id and level_no > v_req.current_level
   order by level_no
   limit 1;
  v_has_next := found;

  if v_action = 'approve' then
    if v_has_next then
      v_next_status := 'pending_' || coalesce(private.role_label(v_req.company_id, v_next.role_id), 'approval');
      update public.approval_requests
         set current_level = v_next.level_no, last_action_at = now()
       where id = v_req.id;
      if v_req.module = 'expense' then
        update public.expenses set approval_status = v_next_status where id = v_req.entity_id;
      else
        update public.employee_leave_requests set approval_status = v_next_status where id = v_req.entity_id;
      end if;
    else
      v_next_status := 'approved';
      update public.approval_requests
         set status = 'approved', completed_at = now(), last_action_at = now()
       where id = v_req.id;
      if v_req.module = 'expense' then
        update public.expenses set approval_status = 'approved', status = 'approved' where id = v_req.entity_id;
      else
        update public.employee_leave_requests set approval_status = 'approved', status = 'approved' where id = v_req.entity_id;
      end if;
    end if;
  elsif v_action = 'reject' then
    v_next_status := 'rejected';
    update public.approval_requests
       set status = 'rejected', completed_at = now(), last_action_at = now()
     where id = v_req.id;
    if v_req.module = 'expense' then
      update public.expenses set approval_status = 'rejected', status = 'rejected' where id = v_req.entity_id;
    else
      update public.employee_leave_requests set approval_status = 'rejected', status = 'rejected' where id = v_req.entity_id;
    end if;
  else
    v_next_status := 'returned';
    update public.approval_requests
       set status = 'returned', completed_at = now(), last_action_at = now()
     where id = v_req.id;
    if v_req.module = 'expense' then
      update public.expenses set approval_status = 'returned', status = 'draft' where id = v_req.entity_id;
    else
      update public.employee_leave_requests set approval_status = 'returned', status = 'pending' where id = v_req.entity_id;
    end if;
  end if;

  insert into public.approval_history
    (request_id, company_id, level_no, approver_user_id, approver_role_id,
     approver_role_label, action, from_status, to_status, remarks)
  values
    (v_req.id, v_req.company_id, v_req.current_level, v_uid, v_member_role,
     private.role_label(v_req.company_id, v_member_role), v_action,
     coalesce(v_prev, 'pending'), v_next_status, nullif(btrim(coalesce(p_remarks, '')), ''));

  select * into v_req from public.approval_requests where id = p_request_id;
  return v_req;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: employee withdraws a pending request
-- ---------------------------------------------------------------------------
create or replace function public.withdraw_approval(p_request_id uuid, p_reason text default null)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_req public.approval_requests%rowtype;
  v_prev text;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  select * into v_req from public.approval_requests where id = p_request_id for update;
  if not found then raise exception 'Approval request not found'; end if;
  if v_req.employee_id <> v_uid then raise exception 'Only the requester can withdraw'; end if;
  if v_req.status <> 'pending' then raise exception 'Only pending requests can be withdrawn'; end if;

  if v_req.module = 'expense' then
    select approval_status into v_prev from public.expenses where id = v_req.entity_id for update;
    update public.expenses
       set approval_status = 'withdrawn', status = 'draft', approval_request_id = null
     where id = v_req.entity_id;
  else
    select approval_status into v_prev from public.employee_leave_requests where id = v_req.entity_id for update;
    update public.employee_leave_requests
       set approval_status = 'withdrawn', status = 'pending', approval_request_id = null
     where id = v_req.entity_id;
  end if;

  update public.approval_requests
     set status = 'withdrawn', completed_at = now(), last_action_at = now()
   where id = v_req.id;

  insert into public.approval_history
    (request_id, company_id, level_no, approver_user_id, action, from_status, to_status, remarks)
  values
    (v_req.id, v_req.company_id, v_req.current_level, v_uid, 'withdraw',
     coalesce(v_prev, 'pending'), 'withdrawn', nullif(btrim(coalesce(p_reason, '')), ''));
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: modify an expense (whitelisted fields) and re-enter approval
-- ---------------------------------------------------------------------------
create or replace function public.modify_expense_for_approval(p_expense_id uuid, p_patch jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_company uuid;
  v_status text;
  v_approval text;
  v_request uuid;
  v_was_active boolean;
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_patch is null or jsonb_typeof(p_patch) <> 'object' then
    raise exception 'Patch must be a JSON object';
  end if;

  select company_id, status, approval_status, approval_request_id
    into v_company, v_status, v_approval, v_request
    from public.expenses
   where id = p_expense_id and user_id = v_uid
   for update;
  if not found then raise exception 'Expense not found or not yours'; end if;
  if not private.is_company_member(v_company) then raise exception 'Company access denied'; end if;

  v_was_active := left(coalesce(v_approval, ''), 8) = 'pending_'
                  or v_approval = 'approved'
                  or v_status = 'approved';

  if v_was_active and v_request is not null then
    update public.approval_requests
       set status = 'withdrawn', completed_at = now(), last_action_at = now()
     where id = v_request and status = 'pending';
    insert into public.approval_history
      (request_id, company_id, level_no, approver_user_id, action, from_status, to_status, remarks)
    select v_request, v_company, current_level, v_uid, 'withdraw',
           coalesce(v_approval, v_status), 'withdrawn', 'Expense modified by requester'
      from public.approval_requests where id = v_request;
  end if;

  update public.expenses
     set expense_date  = case when p_patch ? 'expense_date' then (p_patch ->> 'expense_date')::date else expense_date end,
         category      = case when p_patch ? 'category' then btrim(p_patch ->> 'category') else category end,
         travel_mode   = case when p_patch ? 'travel_mode' then nullif(btrim(p_patch ->> 'travel_mode'), '') else travel_mode end,
         from_location = case when p_patch ? 'from_location' then nullif(btrim(p_patch ->> 'from_location'), '') else from_location end,
         to_location   = case when p_patch ? 'to_location' then nullif(btrim(p_patch ->> 'to_location'), '') else to_location end,
         description   = case when p_patch ? 'description' then nullif(btrim(p_patch ->> 'description'), '') else description end,
         receipt_number= case when p_patch ? 'receipt_number' then nullif(btrim(p_patch ->> 'receipt_number'), '') else receipt_number end,
         amount        = case when p_patch ? 'amount' then (p_patch ->> 'amount')::numeric else amount end,
         revision      = case when v_was_active then revision + 1 else revision end,
         approval_status = case when v_was_active then null else approval_status end,
         approval_request_id = case when v_was_active then null else approval_request_id end,
         status = case when v_was_active then 'draft' else status end
   where id = p_expense_id;

  if v_was_active then
    return public.submit_expense_for_approval(p_expense_id);
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- RPC: record reimbursement payment (idempotent)
-- ---------------------------------------------------------------------------
create or replace function public.record_expense_payment(
  p_expense_id uuid,
  p_amount numeric,
  p_method text default null,
  p_reference text default null,
  p_idempotency_key text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_company uuid;
  v_total numeric(14,2);
  v_status text;
  v_approval text;
  v_paid numeric(14,2);
  v_key text;
  v_payment uuid;
  v_new_paid numeric(14,2);
begin
  if v_uid is null then raise exception 'Authentication required'; end if;
  if p_amount is null or p_amount <= 0 then raise exception 'Payment amount must be positive'; end if;

  select company_id, amount, status, approval_status
    into v_company, v_total, v_status, v_approval
    from public.expenses
   where id = p_expense_id
   for update;
  if not found then raise exception 'Expense not found'; end if;
  if not private.is_company_member(v_company) then raise exception 'Company access denied'; end if;
  if not private.has_permission(v_company, 'finance') then
    raise exception 'You are not allowed to record payments';
  end if;
  if v_status <> 'approved' or (v_approval is not null and v_approval <> 'approved') then
    raise exception 'Only fully approved expenses can be paid';
  end if;

  v_key := coalesce(nullif(btrim(p_idempotency_key), ''), gen_random_uuid()::text);

  insert into public.expense_payments
    (company_id, expense_id, amount, method, reference, idempotency_key, paid_by)
  values
    (v_company, p_expense_id, p_amount, nullif(btrim(p_method), ''), nullif(btrim(p_reference), ''), v_key, v_uid)
  on conflict (company_id, idempotency_key) do nothing
  returning id into v_payment;

  if v_payment is null then
    select id into v_payment from public.expense_payments
     where company_id = v_company and idempotency_key = v_key;
    return v_payment;
  end if;

  select coalesce(sum(amount), 0) into v_paid
    from public.expense_payments where expense_id = p_expense_id;
  if v_paid > v_total + 0.009 then
    raise exception 'Payment exceeds the expense amount (paid %, total %)', v_paid, v_total;
  end if;

  v_new_paid := v_paid;
  update public.expenses
     set payment_status = case when v_new_paid >= v_total - 0.009 then 'paid' else 'partially_paid' end,
         paid_at = case when v_new_paid >= v_total - 0.009 then now() else paid_at end,
         paid_by = case when v_new_paid >= v_total - 0.009 then v_uid else paid_by end
   where id = p_expense_id;

  return v_payment;
end;
$$;

-- ---------------------------------------------------------------------------
-- Read views
-- ---------------------------------------------------------------------------
create or replace view public.v_pending_approvals
with (security_invoker = true) as
select
  r.id,
  r.company_id,
  r.module,
  r.entity_id,
  r.employee_id,
  r.workflow_id,
  r.current_level,
  r.status,
  r.amount,
  r.submitted_at,
  l.role_id          as approver_role_id,
  l.approver_user_id as approver_user_id,
  cr.label           as approver_role_label,
  e.category         as expense_category,
  e.expense_date     as expense_date,
  e.description      as expense_description
from public.approval_requests r
join public.approval_workflows w on w.id = r.workflow_id
join public.approval_levels l
  on l.workflow_id = r.workflow_id and l.level_no = r.current_level
left join public.company_roles cr on cr.id = l.role_id
left join public.expenses e on r.module = 'expense' and e.id = r.entity_id
where r.status = 'pending';

create or replace view public.v_expense_approval
with (security_invoker = true) as
select
  e.id,
  e.company_id,
  e.user_id,
  e.amount,
  e.status            as legacy_status,
  e.approval_status,
  e.payment_status,
  e.approval_request_id,
  r.current_level,
  l.role_id           as current_role_id,
  cr.label            as current_role_label
from public.expenses e
left join public.approval_requests r
  on r.id = e.approval_request_id and r.status = 'pending'
left join public.approval_levels l
  on l.workflow_id = r.workflow_id and l.level_no = r.current_level
left join public.company_roles cr on cr.id = l.role_id;

grant select on public.v_pending_approvals, public.v_expense_approval to authenticated;

-- ---------------------------------------------------------------------------
-- Function grants
-- ---------------------------------------------------------------------------
revoke execute on function public.configure_approval_workflow(uuid, text, jsonb, text, boolean, numeric, numeric) from public, anon;
revoke execute on function public.submit_expense_for_approval(uuid) from public, anon;
revoke execute on function public.submit_leave_for_approval(uuid) from public, anon;
revoke execute on function public.review_approval(uuid, text, text) from public, anon;
revoke execute on function public.withdraw_approval(uuid, text) from public, anon;
revoke execute on function public.modify_expense_for_approval(uuid, jsonb) from public, anon;
revoke execute on function public.record_expense_payment(uuid, numeric, text, text, text) from public, anon;

grant execute on function public.configure_approval_workflow(uuid, text, jsonb, text, boolean, numeric, numeric) to authenticated, service_role;
grant execute on function public.submit_expense_for_approval(uuid) to authenticated, service_role;
grant execute on function public.submit_leave_for_approval(uuid) to authenticated, service_role;
grant execute on function public.review_approval(uuid, text, text) to authenticated, service_role;
grant execute on function public.withdraw_approval(uuid, text) to authenticated, service_role;
grant execute on function public.modify_expense_for_approval(uuid, jsonb) to authenticated, service_role;
grant execute on function public.record_expense_payment(uuid, numeric, text, text, text) to authenticated, service_role;

commit;

-- Verification (read-only):
-- select * from public.approval_workflows order by company_id, module, name;
-- select * from public.approval_levels order by workflow_id, level_no;
-- select * from public.v_pending_approvals;
-- select table_name, column_name from information_schema.columns
--  where table_schema='public'
--    and table_name in ('expenses','employee_leave_requests')
--    and column_name in ('approval_status','approval_request_id','revision','payment_status');
