-- Daily Kharcha — migration 0009: Petty Cash / Advance workflow + ledger
--
-- Additive and reversible (0009_petty_cash_advance.down.sql).
-- Workflow: draft > submitted > manager_approved > finance_approved > paid >
-- settlement_submitted > closed, plus rejected and cancelled.
-- Rules enforced server-side: no self-approval, overdue advances block new
-- submissions, policy limits, finance/HR ledger + pending/overdue lists, audit.

begin;

-- Helpers (kept in this migration so it can be tested standalone)
create or replace function private.dk_audit(
  p_company uuid, p_action text, p_table text default null,
  p_entity uuid default null, p_detail jsonb default '{}'::jsonb
) returns void language sql security definer set search_path = '' as $$
  insert into public.company_audit_logs (company_id, actor_id, action, entity_table, entity_id, detail)
  values (p_company, auth.uid(), p_action, p_table, p_entity, coalesce(p_detail, '{}'::jsonb));
$$;

create or replace function private.dk_has_role(
  p_company uuid, p_roles text[], p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.company_memberships m
    left join public.company_roles r on r.id = m.role_id and r.active
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active'
      and (lower(m.role) = any(p_roles)
           or (r.id is not null and lower(r.role_key) = any(p_roles)))
  );
$$;

create or replace function private.dk_is_member(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.company_memberships m
    where m.company_id = p_company and m.user_id = p_user and m.status = 'active');
$$;

create or replace function private.dk_is_hr(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select private.dk_has_role(p_company,
    array['company_owner','owner','company_admin','admin','hr_admin','hr'], p_user);
$$;

create or replace function private.dk_is_finance(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select private.dk_is_hr(p_company, p_user)
      or private.dk_has_role(p_company, array['finance_admin','finance','accounts'], p_user);
$$;

create or replace function private.dk_is_manager(p_company uuid, p_user uuid default auth.uid())
returns boolean language sql stable security definer set search_path = '' as $$
  select private.dk_is_finance(p_company, p_user)
      or private.dk_has_role(p_company,
        array['manager','team_leader','team_lead','department_head','director',
              'managing_director','vice_president','senior_manager','deputy_manager'], p_user);
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.petty_cash_policies (
  company_id uuid primary key references public.companies(id) on delete cascade,
  max_advance_amount numeric(14,2) not null default 5000 check (max_advance_amount >= 0),
  max_open_advances integer not null default 1 check (max_open_advances between 1 and 20),
  settlement_due_days integer not null default 7 check (settlement_due_days between 1 and 90),
  currency text not null default 'INR' check (currency = 'INR'),
  updated_by uuid,
  updated_at timestamptz not null default now()
);

create table if not exists public.advance_requests (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  requester_id uuid not null references public.profiles(id) on delete cascade,
  amount numeric(14,2) not null check (amount > 0),
  purpose text not null check (length(btrim(purpose)) between 3 and 500),
  needed_date date not null,
  attachment_path text,
  status text not null default 'draft' check (status in (
    'draft','submitted','manager_approved','finance_approved','paid',
    'settlement_submitted','closed','rejected','cancelled')),
  manager_reviewed_by uuid,
  manager_reviewed_at timestamptz,
  finance_reviewed_by uuid,
  finance_reviewed_at timestamptz,
  rejection_reason text,
  paid_by uuid,
  paid_at timestamptz,
  settlement_due_date date,
  settlement_bills_total numeric(14,2) not null default 0 check (settlement_bills_total >= 0),
  settlement_returned numeric(14,2) not null default 0 check (settlement_returned >= 0),
  settlement_reimbursed numeric(14,2) not null default 0 check (settlement_reimbursed >= 0),
  settlement_notes text,
  closed_by uuid,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists advance_requests_company_idx
  on public.advance_requests(company_id, status, created_at desc);
create index if not exists advance_requests_requester_idx
  on public.advance_requests(company_id, requester_id, created_at desc);

create table if not exists public.advance_settlements (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies(id) on delete cascade,
  advance_id uuid not null references public.advance_requests(id) on delete cascade,
  requester_id uuid not null references public.profiles(id) on delete cascade,
  bills_total numeric(14,2) not null default 0 check (bills_total >= 0),
  balance_returned numeric(14,2) not null default 0 check (balance_returned >= 0),
  balance_reimbursed numeric(14,2) not null default 0 check (balance_reimbursed >= 0),
  notes text,
  bill_paths jsonb not null default '[]'::jsonb,
  status text not null default 'submitted' check (status in ('submitted','closed','rejected')),
  submitted_at timestamptz not null default now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text
);
create index if not exists advance_settlements_advance_idx
  on public.advance_settlements(advance_id, submitted_at desc);

create table if not exists public.advance_status_history (
  id bigserial primary key,
  advance_id uuid not null references public.advance_requests(id) on delete cascade,
  from_status text,
  to_status text not null,
  actor_id uuid,
  note text,
  created_at timestamptz not null default now()
);
create index if not exists advance_status_history_adv_idx
  on public.advance_status_history(advance_id, created_at);

create or replace function private.dk_advance_overdue(p_status text, p_due date)
returns boolean language sql stable as $$
  select p_status = 'paid' and p_due is not null and p_due < current_date;
$$;

create or replace function private.dk_policy_row(p_company uuid)
returns jsonb language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select jsonb_build_object(
       'company_id', p.company_id, 'max_advance_amount', p.max_advance_amount,
       'max_open_advances', p.max_open_advances, 'settlement_due_days', p.settlement_due_days,
       'currency', p.currency, 'updated_at', p.updated_at)
     from public.petty_cash_policies p where p.company_id = p_company),
    jsonb_build_object('company_id', p_company, 'max_advance_amount', 5000,
      'max_open_advances', 1, 'settlement_due_days', 7, 'currency', 'INR'));
$$;

create or replace function private.dk_advance_json(a public.advance_requests)
returns jsonb language sql stable as $$
  select to_jsonb(a) || jsonb_build_object(
    'is_overdue', private.dk_advance_overdue(a.status, a.settlement_due_date),
    'overdue_days', case when private.dk_advance_overdue(a.status, a.settlement_due_date)
                         then greatest(0, current_date - a.settlement_due_date) else 0 end
  );
$$;

create or replace function private.dk_advance_history(
  p_advance_id uuid, p_from text, p_to text, p_note text default null)
returns void language sql security definer set search_path = '' as $$
  insert into public.advance_status_history (advance_id, from_status, to_status, actor_id, note)
  values (p_advance_id, p_from, p_to, auth.uid(), p_note);
$$;

-- ---------------------------------------------------------------------------
-- Policy RPCs
-- ---------------------------------------------------------------------------
create or replace function public.advance_policy_get(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  return private.dk_policy_row(p_company);
end;
$$;

create or replace function public.advance_policy_save(
  p_company uuid, p_max_advance_amount numeric, p_max_open_advances integer, p_settlement_due_days integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v public.petty_cash_policies%rowtype;
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can update advance policy.' using errcode = '42501'; end if;
  if p_max_advance_amount is null or p_max_advance_amount < 0 then raise exception 'Max advance amount must be zero or more.'; end if;
  if p_max_open_advances is null or p_max_open_advances < 1 or p_max_open_advances > 20 then raise exception 'Max open advances must be between 1 and 20.'; end if;
  if p_settlement_due_days is null or p_settlement_due_days < 1 or p_settlement_due_days > 90 then raise exception 'Settlement due days must be between 1 and 90.'; end if;
  insert into public.petty_cash_policies (company_id, max_advance_amount, max_open_advances, settlement_due_days, updated_by, updated_at)
  values (p_company, p_max_advance_amount, p_max_open_advances, p_settlement_due_days, auth.uid(), now())
  on conflict (company_id) do update
    set max_advance_amount = excluded.max_advance_amount,
        max_open_advances = excluded.max_open_advances,
        settlement_due_days = excluded.settlement_due_days,
        updated_by = auth.uid(), updated_at = now()
  returning * into v;
  perform private.dk_audit(p_company, 'advance_policy_updated', 'petty_cash_policies', null,
    jsonb_build_object('max_advance_amount', v.max_advance_amount, 'max_open_advances', v.max_open_advances,
                       'settlement_due_days', v.settlement_due_days));
  return private.dk_policy_row(p_company);
end;
$$;

-- ---------------------------------------------------------------------------
-- Employee workflow RPCs
-- ---------------------------------------------------------------------------
create or replace function public.advance_save_draft(
  p_company uuid,
  p_id uuid default null,
  p_amount numeric default null,
  p_purpose text default null,
  p_needed_date date default null,
  p_attachment_path text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.advance_requests%rowtype;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  if p_id is null then
    if p_amount is null or p_amount <= 0 then raise exception 'Amount must be greater than zero.'; end if;
    if length(btrim(coalesce(p_purpose, ''))) < 3 then raise exception 'Purpose is required.'; end if;
    insert into public.advance_requests (company_id, requester_id, amount, purpose, needed_date, attachment_path, status)
    values (p_company, auth.uid(), p_amount, btrim(p_purpose), coalesce(p_needed_date, current_date), p_attachment_path, 'draft')
    returning * into a;
    perform private.dk_audit(p_company, 'advance_draft_created', 'advance_requests', a.id, jsonb_build_object('amount', a.amount));
  else
    select * into a from public.advance_requests where id = p_id and company_id = p_company for update;
    if not found then raise exception 'Advance request not found.'; end if;
    if a.requester_id <> auth.uid() then raise exception 'You can only edit your own draft.' using errcode = '42501'; end if;
    if a.status <> 'draft' then raise exception 'Only draft advances can be edited.'; end if;
    update public.advance_requests
      set amount = coalesce(p_amount, amount), purpose = coalesce(nullif(btrim(p_purpose), ''), purpose),
          needed_date = coalesce(p_needed_date, needed_date),
          attachment_path = coalesce(p_attachment_path, attachment_path), updated_at = now()
    where id = a.id returning * into a;
    if a.amount <= 0 then raise exception 'Amount must be greater than zero.'; end if;
  end if;
  return private.dk_advance_json(a);
end;
$$;

create or replace function public.advance_submit(p_advance_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.advance_requests%rowtype;
  pol jsonb;
  open_count int;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id <> auth.uid() then raise exception 'You can only submit your own advance.' using errcode = '42501'; end if;
  if a.status <> 'draft' then raise exception 'Only draft advances can be submitted.'; end if;
  pol := private.dk_policy_row(a.company_id);
  if a.amount > (pol->>'max_advance_amount')::numeric then
    raise exception 'Advance amount exceeds the company limit of %.', (pol->>'max_advance_amount')::numeric;
  end if;
  if a.needed_date < current_date then raise exception 'Needed date cannot be in the past.'; end if;
  if exists (select 1 from public.advance_requests x
             where x.company_id = a.company_id and x.requester_id = auth.uid()
               and private.dk_advance_overdue(x.status, x.settlement_due_date)) then
    raise exception 'You have an overdue advance settlement. Please settle it before requesting a new advance.';
  end if;
  select count(*) into open_count from public.advance_requests x
  where x.company_id = a.company_id and x.requester_id = auth.uid()
    and x.status in ('submitted','manager_approved','finance_approved','paid','settlement_submitted')
    and x.id <> a.id;
  if open_count >= (pol->>'max_open_advances')::int then
    raise exception 'You already have the maximum number of open advances (%).', (pol->>'max_open_advances')::int;
  end if;
  update public.advance_requests set status = 'submitted', updated_at = now() where id = a.id returning * into a;
  perform private.dk_advance_history(a.id, 'draft', 'submitted', null);
  perform private.dk_audit(a.company_id, 'advance_submitted', 'advance_requests', a.id, jsonb_build_object('amount', a.amount));
  return private.dk_advance_json(a);
end;
$$;

create or replace function public.advance_cancel(p_advance_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.advance_requests%rowtype;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id <> auth.uid() then raise exception 'You can only cancel your own advance.' using errcode = '42501'; end if;
  if a.status not in ('draft','submitted') then raise exception 'Only draft or submitted advances can be cancelled.'; end if;
  update public.advance_requests set status = 'cancelled', updated_at = now() where id = a.id returning * into a;
  perform private.dk_advance_history(a.id, case when a.status = 'cancelled' then 'draft' else a.status end, 'cancelled', null);
  perform private.dk_audit(a.company_id, 'advance_cancelled', 'advance_requests', a.id, '{}'::jsonb);
  return private.dk_advance_json(a);
end;
$$;

create or replace function public.advance_manager_review(
  p_advance_id uuid, p_approve boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.advance_requests%rowtype;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id = auth.uid() then raise exception 'You cannot approve your own request.' using errcode = '42501'; end if;
  if not private.dk_is_manager(a.company_id) then raise exception 'Only managers can review advances at this stage.' using errcode = '42501'; end if;
  if a.status <> 'submitted' then raise exception 'Advance is not awaiting manager approval.'; end if;
  update public.advance_requests
    set status = case when p_approve then 'manager_approved' else 'rejected' end,
        manager_reviewed_by = auth.uid(), manager_reviewed_at = now(),
        rejection_reason = case when p_approve then rejection_reason else coalesce(p_note, 'Rejected by manager') end,
        updated_at = now()
  where id = a.id returning * into a;
  perform private.dk_advance_history(a.id, 'submitted', a.status, p_note);
  perform private.dk_audit(a.company_id, case when p_approve then 'advance_manager_approved' else 'advance_rejected' end,
    'advance_requests', a.id, jsonb_build_object('note', p_note));
  return private.dk_advance_json(a);
end;
$$;

create or replace function public.advance_finance_review(
  p_advance_id uuid, p_approve boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a public.advance_requests%rowtype;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id = auth.uid() then raise exception 'You cannot approve your own request.' using errcode = '42501'; end if;
  if not private.dk_is_finance(a.company_id) then raise exception 'Only Finance/HR can review advances at this stage.' using errcode = '42501'; end if;
  if a.status <> 'manager_approved' then raise exception 'Advance is not awaiting finance approval.'; end if;
  update public.advance_requests
    set status = case when p_approve then 'finance_approved' else 'rejected' end,
        finance_reviewed_by = auth.uid(), finance_reviewed_at = now(),
        rejection_reason = case when p_approve then rejection_reason else coalesce(p_note, 'Rejected by finance') end,
        updated_at = now()
  where id = a.id returning * into a;
  perform private.dk_advance_history(a.id, 'manager_approved', a.status, p_note);
  perform private.dk_audit(a.company_id, case when p_approve then 'advance_finance_approved' else 'advance_rejected' end,
    'advance_requests', a.id, jsonb_build_object('note', p_note));
  return private.dk_advance_json(a);
end;
$$;

create or replace function public.advance_mark_paid(p_advance_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.advance_requests%rowtype;
  pol jsonb;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id = auth.uid() then raise exception 'You cannot approve or pay your own request.' using errcode = '42501'; end if;
  if not private.dk_is_finance(a.company_id) then raise exception 'Only Finance/HR can mark an advance paid.' using errcode = '42501'; end if;
  if a.status <> 'finance_approved' then raise exception 'Advance is not awaiting payment.'; end if;
  pol := private.dk_policy_row(a.company_id);
  update public.advance_requests
    set status = 'paid', paid_by = auth.uid(), paid_at = now(),
        settlement_due_date = current_date + ((pol->>'settlement_due_days')::int),
        updated_at = now()
  where id = a.id returning * into a;
  perform private.dk_advance_history(a.id, 'finance_approved', 'paid', null);
  perform private.dk_audit(a.company_id, 'advance_paid', 'advance_requests', a.id,
    jsonb_build_object('amount', a.amount, 'due_date', a.settlement_due_date));
  return private.dk_advance_json(a);
end;
$$;

create or replace function public.advance_submit_settlement(
  p_advance_id uuid,
  p_bills_total numeric,
  p_balance_returned numeric default 0,
  p_balance_reimbursed numeric default 0,
  p_notes text default null,
  p_bill_paths jsonb default '[]'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.advance_requests%rowtype;
  s public.advance_settlements%rowtype;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id <> auth.uid() then raise exception 'You can only settle your own advance.' using errcode = '42501'; end if;
  if a.status <> 'paid' then raise exception 'Settlement can only be submitted after the advance is paid.'; end if;
  if coalesce(p_bills_total, -1) < 0 or coalesce(p_balance_returned, 0) < 0 or coalesce(p_balance_reimbursed, 0) < 0 then
    raise exception 'Settlement amounts cannot be negative.';
  end if;
  insert into public.advance_settlements
    (company_id, advance_id, requester_id, bills_total, balance_returned, balance_reimbursed, notes, bill_paths)
  values (a.company_id, a.id, auth.uid(), coalesce(p_bills_total,0), coalesce(p_balance_returned,0),
          coalesce(p_balance_reimbursed,0), p_notes, coalesce(p_bill_paths, '[]'::jsonb))
  returning * into s;
  update public.advance_requests
    set status = 'settlement_submitted',
        settlement_bills_total = s.bills_total,
        settlement_returned = s.balance_returned,
        settlement_reimbursed = s.balance_reimbursed,
        settlement_notes = p_notes, updated_at = now()
  where id = a.id returning * into a;
  perform private.dk_advance_history(a.id, 'paid', 'settlement_submitted', p_notes);
  perform private.dk_audit(a.company_id, 'advance_settlement_submitted', 'advance_settlements', s.id,
    jsonb_build_object('advance_id', a.id, 'bills_total', s.bills_total, 'returned', s.balance_returned, 'reimbursed', s.balance_reimbursed));
  return private.dk_advance_json(a) || jsonb_build_object('settlement_id', s.id);
end;
$$;

create or replace function public.advance_close_settlement(
  p_advance_id uuid, p_approve boolean, p_note text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  a public.advance_requests%rowtype;
  s public.advance_settlements%rowtype;
  prev text;
begin
  select * into a from public.advance_requests where id = p_advance_id for update;
  if not found then raise exception 'Advance request not found.'; end if;
  if a.requester_id = auth.uid() then raise exception 'You cannot review your own settlement.' using errcode = '42501'; end if;
  if not private.dk_is_finance(a.company_id) then raise exception 'Only Finance/HR can close settlements.' using errcode = '42501'; end if;
  if a.status <> 'settlement_submitted' then raise exception 'No settlement is awaiting review.'; end if;
  select * into s from public.advance_settlements where advance_id = a.id and status = 'submitted' order by submitted_at desc limit 1 for update;
  if not found then raise exception 'Settlement record not found.'; end if;
  prev := a.status;
  update public.advance_settlements
    set status = case when p_approve then 'closed' else 'rejected' end,
        reviewed_by = auth.uid(), reviewed_at = now(), review_note = p_note
  where id = s.id;
  if p_approve then
    update public.advance_requests set status = 'closed', closed_by = auth.uid(), closed_at = now(), updated_at = now()
    where id = a.id returning * into a;
  else
    update public.advance_requests set status = 'paid', updated_at = now()
    where id = a.id returning * into a;
  end if;
  perform private.dk_advance_history(a.id, prev, a.status, p_note);
  perform private.dk_audit(a.company_id, case when p_approve then 'advance_settlement_closed' else 'advance_settlement_rejected' end,
    'advance_requests', a.id, jsonb_build_object('note', p_note));
  return private.dk_advance_json(a) || jsonb_build_object('settlement_id', s.id, 'settlement_status', case when p_approve then 'closed' else 'rejected' end);
end;
$$;

create or replace function public.my_advances(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;
  return (
    select coalesce(jsonb_agg(private.dk_advance_json(a) order by a.created_at desc), '[]'::jsonb)
    from public.advance_requests a
    where a.company_id = p_company and a.requester_id = auth.uid()
  );
end;
$$;

-- ---------------------------------------------------------------------------
-- Finance ledger + pending/overdue lists
-- ---------------------------------------------------------------------------
create or replace function private.dk_advance_ledger_json(p_company uuid, p_only_pending boolean default false)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  return (
    select coalesce(jsonb_agg(
      private.dk_advance_json(a) || jsonb_build_object(
        'employee_name', coalesce(p.full_name, ''),
        'employee_designation', coalesce(p.designation, ''),
        'settlement_due', a.settlement_due_date,
        'pending_action', case
          when a.status = 'submitted' then 'Manager review'
          when a.status = 'manager_approved' then 'Finance review'
          when a.status = 'finance_approved' then 'Mark paid'
          when a.status = 'settlement_submitted' then 'Close settlement'
          when a.status = 'paid' then 'Awaiting settlement'
          else null end
      ) order by private.dk_advance_overdue(a.status, a.settlement_due_date) desc, a.created_at desc
    ), '[]'::jsonb)
    from public.advance_requests a
    join public.profiles p on p.id = a.requester_id
    where a.company_id = p_company
      and (not p_only_pending or a.status in (
        'submitted','manager_approved','finance_approved','paid','settlement_submitted'))
  );
end;
$$;

create or replace function public.advance_ledger(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can view the advance ledger.' using errcode = '42501'; end if;
  perform private.dk_audit(p_company, 'advance_ledger_viewed', 'advance_requests', null, '{}'::jsonb);
  return private.dk_advance_ledger_json(p_company, false);
end;
$$;

create or replace function public.advance_pending_overdue(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.dk_is_finance(p_company) then raise exception 'Only Finance/HR can view pending/overdue advances.' using errcode = '42501'; end if;
  return private.dk_advance_ledger_json(p_company, true);
end;
$$;

-- Manager / finance action queue, including the requester's own row flagged so
-- the UI can hide self-approval actions (server still rejects them).
create or replace function public.advance_pending_approvals(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  is_fin boolean := private.dk_is_finance(p_company);
  is_mgr boolean := private.dk_is_manager(p_company);
  out_arr jsonb;
begin
  if not private.dk_is_manager(p_company) then
    raise exception 'Only managers/Finance can view pending advance approvals.' using errcode = '42501';
  end if;
  select coalesce(jsonb_agg(
    private.dk_advance_json(a) || jsonb_build_object(
      'employee_name', coalesce(p.full_name, ''),
      'employee_designation', coalesce(p.designation, ''),
      'is_self', a.requester_id = auth.uid(),
      'can_manager_review', (a.status = 'submitted' and a.requester_id <> auth.uid()),
      'can_finance_review', (a.status = 'manager_approved' and is_fin and a.requester_id <> auth.uid()),
      'can_mark_paid', (a.status = 'finance_approved' and is_fin and a.requester_id <> auth.uid()),
      'can_close_settlement', (a.status = 'settlement_submitted' and is_fin and a.requester_id <> auth.uid())
    ) order by a.created_at desc
  ), '[]'::jsonb)
  into out_arr
  from public.advance_requests a
  join public.profiles p on p.id = a.requester_id
  where a.company_id = p_company
    and a.status in ('submitted','manager_approved','finance_approved','settlement_submitted')
    and (a.requester_id <> auth.uid() or is_fin);
  return out_arr;
end;
$$;

-- ---------------------------------------------------------------------------
-- Dashboard notifications (derived, no persistence needed)
-- ---------------------------------------------------------------------------
create or replace function public.dashboard_notifications(p_company uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  items jsonb := '[]'::jsonb;
  n integer;
begin
  if not private.dk_is_member(p_company) then raise exception 'Not an active company member' using errcode = '42501'; end if;

  if private.dk_is_manager(p_company) then
    select count(*) into n from public.employee_leave_requests where company_id = p_company and status = 'pending' and employee_id <> auth.uid();
    if n > 0 then items := items || jsonb_build_object('id','leave-pending','kind','leave','title', n || ' leave request(s) pending review','body','Open Leave to review pending requests.','created_at', now()); end if;
    select count(*) into n from public.attendance_corrections where company_id = p_company and status = 'pending' and user_id <> auth.uid();
    if n > 0 then items := items || jsonb_build_object('id','correction-pending','kind','attendance','title', n || ' attendance correction(s) pending','body','Review missed-punch corrections.','created_at', now()); end if;
    select count(*) into n from public.attendance_requests where company_id = p_company and status = 'pending' and user_id <> auth.uid();
    if n > 0 then items := items || jsonb_build_object('id','wfh-pending','kind','attendance','title', n || ' WFH request(s) pending','body','Review work-from-home requests.','created_at', now()); end if;
  end if;
  if private.dk_is_hr(p_company) then
    select count(*) into n from public.expenses where company_id = p_company and status = 'submitted' and user_id <> auth.uid();
    if n > 0 then items := items || jsonb_build_object('id','expense-pending','kind','expense','title', n || ' expense(s) pending approval','body','Open Expenses to review.','created_at', now()); end if;
    select count(*) into n from public.salary_slips where company_id = p_company and status = 'draft';
    if n > 0 then items := items || jsonb_build_object('id','salary-drafts','kind','salary','title', n || ' salary draft(s) awaiting approval','body','Open Finance to review payroll drafts.','created_at', now()); end if;
  end if;
  if private.dk_is_finance(p_company) then
    select count(*) into n from public.advance_requests where company_id = p_company and status in ('manager_approved','finance_approved','settlement_submitted') and requester_id <> auth.uid();
    if n > 0 then items := items || jsonb_build_object('id','advance-finance','kind','advance','title', n || ' advance request(s) need Finance action','body','Open Finance > Petty Cash / Advance.','created_at', now()); end if;
    select count(*) into n from public.advance_requests where company_id = p_company and private.dk_advance_overdue(status, settlement_due_date);
    if n > 0 then items := items || jsonb_build_object('id','advance-overdue','kind','advance','title', n || ' advance settlement(s) overdue','body','Follow up with the employees in the ledger.','created_at', now()); end if;
  end if;

  declare
    own_items jsonb;
  begin
    select coalesce(jsonb_agg(jsonb_build_object(
      'id', 'own-advance-' || a.id, 'kind', 'advance',
      'title', 'Advance ' || replace(a.status, '_', ' ') || ' — ₹' || to_char(a.amount, 'FM999999990.00'),
      'body', a.purpose, 'created_at', a.updated_at) order by a.updated_at desc), '[]'::jsonb)
    into own_items
    from (select * from public.advance_requests where company_id = p_company and requester_id = auth.uid() order by updated_at desc limit 5) a;
    return coalesce(own_items, '[]'::jsonb) || coalesce(items, '[]'::jsonb);
  end;
end;
$$;

-- ---------------------------------------------------------------------------
-- RLS & grants
-- ---------------------------------------------------------------------------
alter table public.petty_cash_policies enable row level security;
alter table public.advance_requests enable row level security;
alter table public.advance_settlements enable row level security;
alter table public.advance_status_history enable row level security;

drop policy if exists petty_cash_policies_select on public.petty_cash_policies;
create policy petty_cash_policies_select on public.petty_cash_policies for select to authenticated
  using (private.dk_is_member(company_id));

drop policy if exists advance_requests_select on public.advance_requests;
create policy advance_requests_select on public.advance_requests for select to authenticated
  using (requester_id = auth.uid() or private.dk_is_finance(company_id));

drop policy if exists advance_settlements_select on public.advance_settlements;
create policy advance_settlements_select on public.advance_settlements for select to authenticated
  using (requester_id = auth.uid() or private.dk_is_finance(company_id));

drop policy if exists advance_status_history_select on public.advance_status_history;
create policy advance_status_history_select on public.advance_status_history for select to authenticated
  using (exists (select 1 from public.advance_requests a where a.id = advance_id
                 and (a.requester_id = auth.uid() or private.dk_is_finance(a.company_id))));

revoke insert, update, delete on public.petty_cash_policies from authenticated, anon;
revoke insert, update, delete on public.advance_requests from authenticated, anon;
revoke insert, update, delete on public.advance_settlements from authenticated, anon;
revoke insert, update, delete on public.advance_status_history from authenticated, anon;
grant select on public.petty_cash_policies, public.advance_requests, public.advance_settlements,
  public.advance_status_history to authenticated;

grant execute on function public.advance_policy_get(uuid) to authenticated;
grant execute on function public.advance_policy_save(uuid, numeric, integer, integer) to authenticated;
grant execute on function public.advance_save_draft(uuid, uuid, numeric, text, date, text) to authenticated;
grant execute on function public.advance_submit(uuid) to authenticated;
grant execute on function public.advance_cancel(uuid) to authenticated;
grant execute on function public.advance_manager_review(uuid, boolean, text) to authenticated;
grant execute on function public.advance_finance_review(uuid, boolean, text) to authenticated;
grant execute on function public.advance_mark_paid(uuid) to authenticated;
grant execute on function public.advance_submit_settlement(uuid, numeric, numeric, numeric, text, jsonb) to authenticated;
grant execute on function public.advance_close_settlement(uuid, boolean, text) to authenticated;
grant execute on function public.my_advances(uuid) to authenticated;
grant execute on function public.advance_ledger(uuid) to authenticated;
grant execute on function public.advance_pending_overdue(uuid) to authenticated;
grant execute on function public.advance_pending_approvals(uuid) to authenticated;
grant execute on function public.dashboard_notifications(uuid) to authenticated;

commit;
